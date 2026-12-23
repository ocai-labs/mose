// The box's file service: the host's only way to read and write the work volume. It runs in the `files`
// container, which mounts nothing but /work and has no network. The host keeps one
// `docker compose exec -T files node /app/files.mjs --serve` open and sends requests over stdio.
//
// A frame, in both directions: a 4-byte big-endian header length, the JSON header, then `header.body` raw bytes when
// the header names a body. Requests: { id, op, path, expectedVersion? }. Answers: { id, ok: true, ... } or
// { id, ok: false, code }. The first frame the service sends is { ready: 1 }.
//
// Every directory on the way to a file is opened without following links and held by fd; /proc/self/fd anchors the
// next step to that inode, so swapping an ancestor for a symbolic link between checks cannot lead outside /work.
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';

export const MAX_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_HEADER_BYTES = 64 * 1024;
export const MAX_LIST_ENTRIES = 2000;
/** A folder with more regular files than this is not listed at all. */
const MAX_LIST_SCAN = 20_000;

export function encodeFrame(header, body) {
  const json = Buffer.from(JSON.stringify(body ? { ...header, body: body.length } : header));
  if (json.length > MAX_HEADER_BYTES) throw new Error('frame header too large');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(json.length);
  return body ? Buffer.concat([length, json, body]) : Buffer.concat([length, json]);
}

/** Collects stream chunks into frames. A malformed or oversized frame throws: the channel cannot be resynchronized. */
export class FrameReader {
  #chunks = [];
  #length = 0;
  #header;
  #maxBody;
  constructor(maxBody = MAX_FILE_BYTES) {
    this.#maxBody = maxBody;
  }
  push(chunk) {
    if (chunk.length) {
      this.#chunks.push(chunk);
      this.#length += chunk.length;
    }
    const frames = [];
    for (;;) {
      if (!this.#header) {
        if (this.#length < 4) break;
        const size = this.#front(4).readUInt32BE(0);
        if (size === 0 || size > MAX_HEADER_BYTES) throw new Error('bad frame header length');
        if (this.#length < 4 + size) break;
        const header = JSON.parse(
          this.#take(4 + size)
            .subarray(4)
            .toString('utf8'),
        );
        if (header === null || typeof header !== 'object' || Array.isArray(header)) throw new Error('bad frame header');
        const body = header.body ?? 0;
        if (!Number.isSafeInteger(body) || body < 0 || body > this.#maxBody) throw new Error('bad frame body length');
        this.#header = header;
      }
      const size = this.#header.body ?? 0;
      if (this.#length < size) break;
      frames.push({ header: this.#header, body: this.#take(size) });
      this.#header = undefined;
    }
    return frames;
  }
  /** The first chunk, joined with the following ones until it holds at least `size` bytes. */
  #front(size) {
    let count = 1;
    for (let held = this.#chunks[0].length; held < size; count++) held += this.#chunks[count].length;
    if (count > 1) this.#chunks.splice(0, count, Buffer.concat(this.#chunks.slice(0, count)));
    return this.#chunks[0];
  }
  #take(size) {
    if (size === 0) return Buffer.alloc(0);
    const front = this.#front(size);
    if (front.length === size) this.#chunks.shift();
    else this.#chunks[0] = front.subarray(size);
    this.#length -= size;
    return front.subarray(0, size);
  }
}

/** The names below /work that a path walks through, or undefined when the path is not acceptable. */
export function workParts(path) {
  if (typeof path !== 'string' || !path.startsWith('/work/') || Buffer.byteLength(path) > 4096) return undefined;
  const parts = path.slice('/work/'.length).split('/');
  const bad = part =>
    // biome-ignore lint/suspicious/noControlCharactersInRegex: rejects names containing C0 control characters or DEL
    !part || part === '.' || part === '..' || Buffer.byteLength(part) > 255 || /[\x00-\x1f\x7f\\]/.test(part);
  return parts.length > 64 || parts.some(bad) ? undefined : parts;
}

class Failure extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}
const failureCode = error =>
  error instanceof Failure
    ? error.code
    : error?.code === 'ENOENT'
      ? 'not_found'
      : error?.code === 'EEXIST'
        ? 'exists'
        : ['ELOOP', 'ENOTDIR', 'EISDIR', 'EACCES', 'EPERM', 'EMLINK'].includes(error?.code)
          ? 'forbidden'
          : 'unavailable';

const C = fs.constants;
const DIRECTORY = C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW;
const at = (dir, name) => `/proc/self/fd/${dir}/${name}`;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

/** Opens /work and each folder in `parts` in turn; returns the last one's fd. Every fd opened is added to `held`. */
function openFolders(parts, create, held) {
  let dir = fs.openSync('/work', DIRECTORY);
  held.push(dir);
  for (const part of parts) {
    let next;
    try {
      next = fs.openSync(at(dir, part), DIRECTORY);
    } catch (error) {
      if (!create || error.code !== 'ENOENT') throw error;
      try {
        fs.mkdirSync(at(dir, part), 0o755);
      } catch (made) {
        if (made.code !== 'EEXIST') throw made;
      }
      next = fs.openSync(at(dir, part), DIRECTORY);
    }
    held.push(next);
    dir = next;
  }
  return dir;
}

/** A regular file's bytes, read whole; `busy` when it changed while being read. */
function readWhole(dir, name, held) {
  const fd = fs.openSync(at(dir, name), C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
  held.push(fd);
  const before = fs.fstatSync(fd);
  if (!before.isFile()) throw new Failure('forbidden');
  if (before.size > MAX_FILE_BYTES) throw new Failure('too_large');
  const bytes = Buffer.allocUnsafe(before.size + 1);
  let total = 0;
  for (;;) {
    const length = fs.readSync(fd, bytes, total, bytes.length - total, null);
    if (!length) break;
    total += length;
    if (total > before.size) throw new Failure('busy');
  }
  const after = fs.fstatSync(fd);
  if (total !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs)
    throw new Failure('busy');
  return { fd, stat: before, bytes: bytes.subarray(0, total) };
}

const operations = {
  read(parts, _request, _body, held) {
    const { stat, bytes } = readWhole(openFolders(parts.slice(0, -1), false, held), parts.at(-1), held);
    return [{ size: bytes.length, mtimeMs: stat.mtimeMs, version: sha256(bytes) }, bytes];
  },
  stat(parts, _request, _body, held) {
    const stat = fs.lstatSync(at(openFolders(parts.slice(0, -1), false, held), parts.at(-1)));
    if (!stat.isFile()) throw new Failure('forbidden');
    return [{ size: stat.size, mtimeMs: stat.mtimeMs }];
  },
  // expectedVersion: 'absent' creates and never replaces; a SHA-256 replaces only that content; without it the
  // file is created or replaced. Always a temporary file in the same folder, then one link or rename.
  write(parts, request, body, held) {
    const expected = request.expectedVersion;
    if (expected !== undefined && expected !== 'absent' && !/^[a-f0-9]{64}$/.test(expected))
      throw new Failure('invalid_request');
    const dir = openFolders(parts.slice(0, -1), true, held);
    const target = at(dir, parts.at(-1));
    let current;
    try {
      current = fs.lstatSync(target);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (current && expected === 'absent') throw new Failure('exists');
    if (current && !current.isFile()) throw new Failure('forbidden');
    if (!current && expected !== undefined && expected !== 'absent') throw new Failure('not_found');
    let opened;
    if (current && expected !== undefined) {
      opened = readWhole(dir, parts.at(-1), held);
      if (sha256(opened.bytes) !== expected) throw new Failure('conflict');
    }
    const temp = at(dir, `.files-${randomBytes(12).toString('hex')}.tmp`);
    const out = fs.openSync(
      temp,
      C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW,
      current ? current.mode & 0o777 : 0o644,
    );
    try {
      try {
        fs.writeFileSync(out, body);
        fs.fsyncSync(out);
      } finally {
        fs.closeSync(out);
      }
      if (expected === 'absent') fs.linkSync(temp, target);
      else {
        if (opened) {
          // The file read above must still be the one at this name, unchanged.
          const now = fs.lstatSync(target);
          const still = fs.fstatSync(opened.fd);
          if (
            !now.isFile() ||
            now.ino !== opened.stat.ino ||
            now.dev !== opened.stat.dev ||
            still.size !== opened.stat.size ||
            still.mtimeMs !== opened.stat.mtimeMs ||
            still.ctimeMs !== opened.stat.ctimeMs
          )
            throw new Failure('conflict');
        }
        fs.renameSync(temp, target);
      }
    } finally {
      // After a rename the temporary name is gone; after a link or a failure it is still there.
      try {
        fs.unlinkSync(temp);
      } catch {}
    }
    return [{ size: body.length, mtimeMs: fs.lstatSync(target).mtimeMs, version: sha256(body) }];
  },
  remove(parts, _request, _body, held) {
    const target = at(openFolders(parts.slice(0, -1), false, held), parts.at(-1));
    if (!fs.lstatSync(target).isFile()) throw new Failure('forbidden');
    fs.unlinkSync(target);
    return [{}];
  },
  // The regular files directly in one folder, newest first. Folders, links and names starting with a dot are left out.
  list(parts, _request, _body, held) {
    const dir = openFolders(parts, false, held);
    const names = fs
      .readdirSync(`/proc/self/fd/${dir}`, { withFileTypes: true })
      .filter(entry => entry.isFile() && !entry.name.startsWith('.'))
      .map(entry => entry.name);
    if (names.length > MAX_LIST_SCAN) throw new Failure('too_large');
    const entries = [];
    for (const name of names) {
      try {
        const stat = fs.lstatSync(at(dir, name));
        if (stat.isFile()) entries.push({ name, size: stat.size, mtimeMs: stat.mtimeMs });
      } catch {
        /* removed since the folder was read */
      }
    }
    entries.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.name < b.name ? -1 : 1));
    const truncated = entries.length > MAX_LIST_ENTRIES;
    const shown = truncated ? entries.slice(0, MAX_LIST_ENTRIES) : entries;
    return [{ count: shown.length, truncated }, Buffer.from(JSON.stringify(shown))];
  },
};

/** One request's answer as [header, body?]. Never throws. */
export function answer(request, body) {
  const id = request.id;
  const held = [];
  try {
    if (!Number.isSafeInteger(id) || !Object.hasOwn(operations, request.op)) throw new Failure('invalid_request');
    if ((request.op === 'write') !== (request.body !== undefined)) throw new Failure('invalid_request');
    const parts = workParts(request.path);
    if (!parts) throw new Failure('invalid_path');
    const [header, bytes] = operations[request.op](parts, request, body, held);
    return [{ id, ok: true, ...header }, bytes];
  } catch (error) {
    return [{ id: Number.isSafeInteger(id) ? id : null, ok: false, code: failureCode(error) }];
  } finally {
    for (const fd of held.reverse()) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

if (process.argv.includes('--serve')) {
  const reader = new FrameReader();
  const send = (header, body) => process.stdout.write(encodeFrame(header, body));
  // The host is the only client. When its end of the pipe closes, or sends something that is not a frame, stop.
  process.stdin.on('data', chunk => {
    let frames;
    try {
      frames = reader.push(chunk);
    } catch {
      process.exit(2);
    }
    for (const frame of frames) send(...answer(frame.header, frame.body));
  });
  process.stdin.on('end', () => process.exit(0));
  process.stdout.on('error', () => process.exit(0));
  send({ ready: 1 });
}
