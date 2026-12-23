import { execFile, execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MAX_FILE_BYTES } from '../../docker/files.mjs';
import { packageRoot } from '../../src/config-check.ts';
import { FilesChannel } from './client.ts';

// The file service (docker/files.mjs) against a throwaway volume and image, in a container run the way compose runs
// the `files` service. Never touches the product work volume (mose-box_work).
// Checks that look inside the container cost a `docker exec` each (about half a second, more when Docker is busy).
vi.setConfig({ testTimeout: 60_000 });
const suffix = `${Date.now()}-${randomBytes(4).toString('hex')}`;
const image = `mose-files-test:${suffix}`;
const volume = `mose-files-test-${suffix}`;
const container = `mose-files-test-${suffix}`;
const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');

function docker(args: string[], timeout = 120_000): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile('docker', args, { cwd: packageRoot, timeout, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) =>
      error
        ? reject(Error(`docker ${args.slice(0, 4).join(' ')} failed (${error.code}): ${stderr.slice(-2000)}`))
        : resolve(stdout.trim()),
    ),
  );
}
/** Runs a snippet of Node inside the idle container, as the service's own user. */
const inside = (code: string) => docker(['exec', container, 'node', '-e', code]);
const json = async (code: string) => JSON.parse(await inside(`console.log(JSON.stringify((()=>{${code}})()))`));
const listing = (dir: string): Promise<string[]> =>
  json(`return require('node:fs').readdirSync(${JSON.stringify(dir)}).sort()`);
const modeOf = (path: string): Promise<string> =>
  json(`return (require('node:fs').lstatSync(${JSON.stringify(path)}).mode & 0o777).toString(8)`);
const textOf = (path: string): Promise<string> =>
  json(`return require('node:fs').readFileSync(${JSON.stringify(path)},'utf8')`);
const exists = (path: string): Promise<boolean> =>
  json(`return require('node:fs').existsSync(${JSON.stringify(path)})`);

const serve = () => new FilesChannel(['exec', '-i', container, 'node', '/app/files.mjs', '--serve']);
let channel: FilesChannel;
const call = (header: Record<string, unknown>, body?: Uint8Array) => channel.request(header, body);
const put = (path: string, body: Uint8Array | string, expectedVersion?: string) =>
  call({ op: 'write', path, ...(expectedVersion === undefined ? {} : { expectedVersion }) }, Buffer.from(body));
const codeOf = async (answer: Promise<{ header: Record<string, unknown> }>) => {
  const { header } = await answer;
  return header.ok === true ? 'ok' : header.code;
};
const noTemps = async (dir: string) =>
  expect((await listing(dir)).filter(name => /^\.files-.*\.tmp$/.test(name))).toEqual([]);

beforeAll(async () => {
  execFileSync(process.execPath, ['scripts/build-runtime.mjs'], { cwd: packageRoot, stdio: 'pipe' });
  await docker(['build', '-f', 'docker/Dockerfile', '-t', image, '.'], 300_000);
  await docker(['volume', 'create', volume]);
  await docker(['run', '--rm', '--user', '0', '-v', `${volume}:/work`, image, 'chown', '1000:1000', '/work']);
  await docker([
    'run',
    '-d',
    '--name',
    container,
    '--network',
    'none',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--read-only',
    '--tmpfs',
    '/tmp:rw,noexec,nosuid,nodev,size=16m,mode=1777',
    '--pids-limit',
    '64',
    '--memory',
    '128m',
    '--cpus',
    '0.25',
    '--user',
    '1000:1000',
    '-v',
    `${volume}:/work`,
    image,
  ]);
  // Awkward files, made inside the volume by the service's own user.
  await inside(`
    const fs = require('node:fs');
    fs.writeFileSync('/work/target.txt', 'target\\n');
    fs.mkdirSync('/work/realdir');
    fs.writeFileSync('/work/realdir/inner.txt', 'inner');
    fs.symlinkSync('/etc/hostname', '/work/link-outside');
    fs.symlinkSync('/work/target.txt', '/work/link-inside');
    fs.symlinkSync('/work/realdir', '/work/dirlink');
    fs.symlinkSync('/etc', '/work/etclink');
    fs.symlinkSync('/tmp', '/work/tmplink');
    fs.symlinkSync('/work/nothing-here', '/work/link-dangling');
    fs.mkdirSync('/work/adir');
    const fd = fs.openSync('/work/big.bin', 'w'); fs.ftruncateSync(fd, ${MAX_FILE_BYTES} + 1); fs.closeSync(fd);
  `);
  await docker(['exec', container, 'mkfifo', '/work/fifo']);
  channel = serve();
  await channel.ready;
}, 360_000);

afterAll(async () => {
  await channel?.close().catch(() => {});
  for (const args of [
    ['rm', '-f', container],
    ['volume', 'rm', '-f', volume],
    ['image', 'rm', '-f', image],
  ])
    await docker(args).catch(() => {});
}, 120_000);

describe('write, read, stat', () => {
  it('round-trips binary bytes and reports version, size and mtime', async () => {
    const bytes = Buffer.concat([Buffer.from([0, 1, 2, 0xff, 0xfe, 0xc3, 0x28, 0x00, 13, 10]), randomBytes(5000)]);
    const wrote = await put('/work/rt/bin.dat', bytes);
    expect(wrote.header).toMatchObject({ ok: true, size: bytes.length, version: sha(bytes) });
    expect(typeof wrote.header.mtimeMs).toBe('number');
    const read = await call({ op: 'read', path: '/work/rt/bin.dat' });
    expect(read.header).toMatchObject({ ok: true, size: bytes.length, version: sha(bytes) });
    expect(read.header.mtimeMs).toBe(wrote.header.mtimeMs);
    expect(read.body.equals(bytes)).toBe(true);
    const stat = await call({ op: 'stat', path: '/work/rt/bin.dat' });
    expect(stat.header).toMatchObject({ ok: true, size: bytes.length, mtimeMs: wrote.header.mtimeMs });
    expect(stat.body).toHaveLength(0);
  });
  it('round-trips an empty file', async () => {
    const wrote = await put('/work/rt/empty', Buffer.alloc(0));
    expect(wrote.header).toMatchObject({ ok: true, size: 0, version: sha(Buffer.alloc(0)) });
    const read = await call({ op: 'read', path: '/work/rt/empty' });
    expect(read.header).toMatchObject({ ok: true, size: 0 });
    expect(read.body).toHaveLength(0);
  });
  it('creates missing parent folders', async () => {
    expect(await codeOf(put('/work/deep/er/still/file.txt', 'x'))).toBe('ok');
    expect(await textOf('/work/deep/er/still/file.txt')).toBe('x');
  });
  it('refuses paths outside /work or with ..', async () => {
    for (const path of [
      '/etc/hostname',
      '/work',
      '/work/',
      '/workx/a',
      'work/a',
      '/work/../etc/hostname',
      '/work/a/../b',
      '/work/./a',
      '/work//a',
      '/work/a\u0000b',
      '/work/a\nb',
      '',
    ]) {
      for (const op of ['read', 'stat', 'remove'])
        expect(await codeOf(call({ op, path })), `${op} ${JSON.stringify(path)}`).toBe('invalid_path');
      expect(await codeOf(put(path, 'x')), `write ${JSON.stringify(path)}`).toBe('invalid_path');
    }
    expect(await codeOf(call({ op: 'read', path: 5 }))).toBe('invalid_path');
    expect(await exists('/etc/pwned')).toBe(false);
  });
});

describe('expectedVersion', () => {
  it("'absent' creates once and never replaces", async () => {
    const first = await put('/work/ev/absent.txt', 'first', 'absent');
    expect(first.header).toMatchObject({ ok: true, version: sha('first') });
    expect(await codeOf(put('/work/ev/absent.txt', 'second', 'absent'))).toBe('exists');
    expect(await textOf('/work/ev/absent.txt')).toBe('first');
    await noTemps('/work/ev');
  });
  it('a matching sha256 replaces; a stale one conflicts and leaves the file alone', async () => {
    await put('/work/ev/ver.txt', 'v1');
    const second = await put('/work/ev/ver.txt', 'v2', sha('v1'));
    expect(second.header).toMatchObject({ ok: true, version: sha('v2') });
    expect(await textOf('/work/ev/ver.txt')).toBe('v2');
    expect(await codeOf(put('/work/ev/ver.txt', 'v3', sha('v1')))).toBe('conflict');
    expect(await textOf('/work/ev/ver.txt')).toBe('v2');
    await noTemps('/work/ev');
  });
  it('a sha256 on a missing file is not_found and creates nothing', async () => {
    expect(await codeOf(put('/work/ev/missing.txt', 'x', sha('anything')))).toBe('not_found');
    expect(await exists('/work/ev/missing.txt')).toBe(false);
    await noTemps('/work/ev');
  });
  it('a malformed expectedVersion is invalid_request', async () => {
    expect(await codeOf(put('/work/ev/bad.txt', 'x', 'not-a-hash'))).toBe('invalid_request');
    expect(await exists('/work/ev/bad.txt')).toBe(false);
  });
  it('without expectedVersion the file is created or replaced', async () => {
    expect(await codeOf(put('/work/ev/plain.txt', 'a'))).toBe('ok');
    expect(await codeOf(put('/work/ev/plain.txt', 'b'))).toBe('ok');
    expect(await textOf('/work/ev/plain.txt')).toBe('b');
  });
});

describe('missing files', () => {
  it('read, stat and remove answer not_found', async () => {
    for (const op of ['read', 'stat', 'remove'])
      expect(await codeOf(call({ op, path: '/work/nope/none.txt' })), op).toBe('not_found');
    expect(await codeOf(call({ op: 'read', path: '/work/none.txt' }))).toBe('not_found');
  });
  it('remove deletes a file and a later stat is not_found', async () => {
    await put('/work/rm/a.txt', 'a');
    expect((await call({ op: 'remove', path: '/work/rm/a.txt' })).header).toMatchObject({ ok: true });
    expect(await codeOf(call({ op: 'stat', path: '/work/rm/a.txt' }))).toBe('not_found');
    expect(await codeOf(call({ op: 'remove', path: '/work/rm/a.txt' }))).toBe('not_found');
  });
});

describe('symbolic links', () => {
  it('as the last name: forbidden for every operation, targets untouched', async () => {
    const hostname = await textOf('/etc/hostname');
    for (const link of ['link-outside', 'link-inside', 'link-dangling']) {
      const path = `/work/${link}`;
      for (const op of ['read', 'stat', 'remove'])
        expect(await codeOf(call({ op, path })), `${op} ${link}`).toBe('forbidden');
      expect(await codeOf(put(path, 'pwned')), `write ${link}`).toBe('forbidden');
      expect(await codeOf(put(path, 'pwned', sha('target\n'))), `write expected ${link}`).toBe('forbidden');
      expect(await codeOf(put(path, 'pwned', 'absent')), `write absent ${link}`).toBe('exists');
    }
    expect(await textOf('/work/target.txt')).toBe('target\n');
    expect(await textOf('/etc/hostname')).toBe(hostname);
    expect(await exists('/work/nothing-here')).toBe(false);
    // The links themselves are still links.
    expect(await json(`return require('node:fs').readlinkSync('/work/link-outside')`)).toBe('/etc/hostname');
    expect(await json(`return require('node:fs').readlinkSync('/work/link-inside')`)).toBe('/work/target.txt');
    await noTemps('/work');
  });
  it('as a folder in the middle of a path: forbidden for read and write, nothing written through it', async () => {
    for (const link of ['dirlink', 'etclink', 'tmplink']) {
      for (const op of ['read', 'stat', 'remove'])
        expect(await codeOf(call({ op, path: `/work/${link}/inner.txt` })), `${op} ${link}`).toBe('forbidden');
      expect(await codeOf(put(`/work/${link}/new.txt`, 'pwned')), `write ${link}`).toBe('forbidden');
      expect(await codeOf(put(`/work/${link}/sub/new.txt`, 'pwned')), `write nested ${link}`).toBe('forbidden');
      expect(await codeOf(call({ op: 'list', path: `/work/${link}` })), `list ${link}`).toBe('forbidden');
    }
    expect(await listing('/work/realdir')).toEqual(['inner.txt']);
    expect(await listing('/tmp')).not.toContain('new.txt');
    expect(await listing('/tmp')).not.toContain('sub');
    expect(await exists('/etc/new.txt')).toBe(false);
    expect(await exists('/etc/sub')).toBe(false);
  });
});

describe('things that are not plain files', () => {
  it('a directory where a file is expected is forbidden', async () => {
    for (const op of ['read', 'stat', 'remove'])
      expect(await codeOf(call({ op, path: '/work/adir' })), op).toBe('forbidden');
    expect(await codeOf(put('/work/adir', 'x'))).toBe('forbidden');
    expect(await codeOf(put('/work/adir', 'x', sha('')))).toBe('forbidden');
    expect(await listing('/work/adir')).toEqual([]);
  });
  it('a named pipe is forbidden and does not hang the service', async () => {
    expect(await codeOf(call({ op: 'read', path: '/work/fifo' }))).toBe('forbidden');
    expect(await codeOf(call({ op: 'stat', path: '/work/fifo' }))).toBe('forbidden');
    expect(await codeOf(call({ op: 'stat', path: '/work/target.txt' }))).toBe('ok');
  });
  it('a file over 20 MB is too_large for read, but stat still answers', async () => {
    expect(await codeOf(call({ op: 'read', path: '/work/big.bin' }))).toBe('too_large');
    expect((await call({ op: 'stat', path: '/work/big.bin' })).header).toMatchObject({
      ok: true,
      size: MAX_FILE_BYTES + 1,
    });
  });
});

describe('atomic writes', () => {
  it('leave no temporary name behind, and keep the permission bits of the file they replace', async () => {
    await put('/work/at/secret.txt', 'one');
    await inside(`require('node:fs').chmodSync('/work/at/secret.txt', 0o600)`);
    expect(await modeOf('/work/at/secret.txt')).toBe('600');
    expect(await codeOf(put('/work/at/secret.txt', 'two'))).toBe('ok');
    expect(await modeOf('/work/at/secret.txt')).toBe('600');
    expect(await codeOf(put('/work/at/secret.txt', 'three', sha('two')))).toBe('ok');
    expect(await modeOf('/work/at/secret.txt')).toBe('600');
    expect(await textOf('/work/at/secret.txt')).toBe('three');
    // Failures too.
    expect(await codeOf(put('/work/at/secret.txt', 'x', sha('stale')))).toBe('conflict');
    expect(await codeOf(put('/work/at/secret.txt', 'x', 'absent'))).toBe('exists');
    expect(await codeOf(put('/work/at/missing.txt', 'x', sha('stale')))).toBe('not_found');
    expect(await codeOf(put('/work/at/secret.txt/child', 'x'))).toBe('forbidden');
    expect(await listing('/work/at')).toEqual(['secret.txt']);
  });
  it('create new files with mode 644', async () => {
    await put('/work/at/new.txt', 'n');
    expect(await modeOf('/work/at/new.txt')).toBe('644');
  });
});

describe('concurrency', () => {
  it('answers 50 pipelined reads of different files with the right id and bytes', async () => {
    const files = Array.from({ length: 5 }, (_, index) => ({
      path: `/work/cc/f${index}.bin`,
      bytes: randomBytes(1000 + index * 40_000),
    }));
    for (const file of files) await put(file.path, file.bytes);
    const requests = Array.from({ length: 50 }, (_, index) => ({ index, file: files[index % files.length]! }));
    const answers = await Promise.all(requests.map(({ file }) => call({ op: 'read', path: file.path })));
    answers.forEach((answer, index) => {
      const { file } = requests[index]!;
      expect(answer.header).toMatchObject({ ok: true, size: file.bytes.length, version: sha(file.bytes) });
      expect(answer.body.equals(file.bytes)).toBe(true);
    });
  });
  it('answers a mix of operations sent at once', async () => {
    const answers = await Promise.all([
      call({ op: 'stat', path: '/work/target.txt' }),
      put('/work/cc/mixed.txt', 'm'),
      call({ op: 'read', path: '/work/none' }),
      call({ op: 'read', path: '/work/link-outside' }),
      call({ op: 'nope', path: '/work/target.txt' }),
    ]);
    expect(answers.map(answer => (answer.header.ok ? 'ok' : answer.header.code))).toEqual([
      'ok',
      'ok',
      'not_found',
      'forbidden',
      'invalid_request',
    ]);
  });
});

describe('list', () => {
  it('returns the regular files directly in the folder, newest first', async () => {
    await inside(`
      const fs = require('node:fs');
      fs.mkdirSync('/work/ls/sub', { recursive: true });
      for (const [name, age] of [['old.txt', 300], ['mid.md', 200], ['new.png', 100]]) {
        fs.writeFileSync('/work/ls/' + name, name);
        const t = new Date(Date.now() - age * 1000);
        fs.utimesSync('/work/ls/' + name, t, t);
      }
      fs.writeFileSync('/work/ls/.hidden', 'h');
      fs.writeFileSync('/work/ls/sub/nested.txt', 'n');
      fs.symlinkSync('/work/target.txt', '/work/ls/link.txt');
      fs.symlinkSync('/etc/hostname', '/work/ls/link-out.txt');
    `);
    const { header, body } = await call({ op: 'list', path: '/work/ls' });
    expect(header).toMatchObject({ ok: true, count: 3, truncated: false });
    const entries = JSON.parse(body.toString('utf8')) as { name: string; size: number; mtimeMs: number }[];
    expect(entries.map(entry => entry.name)).toEqual(['new.png', 'mid.md', 'old.txt']);
    expect(entries.map(entry => entry.size)).toEqual([7, 6, 7]);
    for (const entry of entries) {
      expect(Object.keys(entry).sort()).toEqual(['mtimeMs', 'name', 'size']);
      expect(typeof entry.mtimeMs).toBe('number');
    }
    expect(entries[0]!.mtimeMs).toBeGreaterThan(entries[1]!.mtimeMs);
    expect(entries[1]!.mtimeMs).toBeGreaterThan(entries[2]!.mtimeMs);
  });
  it('an empty folder lists as []; a missing folder is not_found; a file is not a folder', async () => {
    await inside(`require('node:fs').mkdirSync('/work/ls-empty')`);
    const empty = await call({ op: 'list', path: '/work/ls-empty' });
    expect(empty.header).toMatchObject({ ok: true, count: 0, truncated: false });
    expect(JSON.parse(empty.body.toString('utf8'))).toEqual([]);
    expect(await codeOf(call({ op: 'list', path: '/work/ls-missing' }))).toBe('not_found');
    expect(await codeOf(call({ op: 'list', path: '/work/target.txt' }))).toBe('forbidden');
  });
});

describe('protocol', () => {
  it('a write without a body, a body on another operation, and an unknown op are invalid_request', async () => {
    expect(await codeOf(call({ op: 'write', path: '/work/pr/a.txt' }))).toBe('invalid_request');
    expect(await codeOf(call({ op: 'read', path: '/work/target.txt' }, Buffer.from('x')))).toBe('invalid_request');
    expect(await codeOf(call({ op: 'stat', path: '/work/target.txt' }, Buffer.from('x')))).toBe('invalid_request');
    expect(await codeOf(call({ op: 'rename', path: '/work/target.txt' }))).toBe('invalid_request');
    expect(await codeOf(call({ op: 'constructor', path: '/work/target.txt' }))).toBe('invalid_request');
    expect(await codeOf(call({ path: '/work/target.txt' }))).toBe('invalid_request');
    expect(await exists('/work/pr/a.txt')).toBe(false);
  });
  it('bytes that are not a frame make the service exit with code 2', async () => {
    const fresh = serve();
    await fresh.ready;
    fresh.raw(Buffer.alloc(4));
    expect(await fresh.exited).toBe(2);
  });
  it('a header that is not JSON makes the service exit with code 2', async () => {
    const fresh = serve();
    await fresh.ready;
    fresh.raw(Buffer.concat([Buffer.from([0, 0, 0, 3]), Buffer.from('abc')]));
    expect(await fresh.exited).toBe(2);
  });
  it('closing stdin makes the service exit with code 0', async () => {
    const fresh = serve();
    await fresh.ready;
    fresh.child.stdin.end();
    expect(await fresh.exited).toBe(0);
  });
});

describe('20 MB through one long-lived exec', () => {
  it('writes and reads back identical bytes', async () => {
    const bytes = randomBytes(MAX_FILE_BYTES);
    const started = performance.now();
    const wrote = await put('/work/mb/twenty.bin', bytes);
    const writeMs = performance.now() - started;
    expect(wrote.header).toMatchObject({ ok: true, size: MAX_FILE_BYTES, version: sha(bytes) });
    const readStarted = performance.now();
    const read = await call({ op: 'read', path: '/work/mb/twenty.bin' });
    const readMs = performance.now() - readStarted;
    expect(read.header).toMatchObject({ ok: true, size: MAX_FILE_BYTES });
    expect(sha(read.body)).toBe(sha(bytes));
    console.log(
      `20 MB over docker exec -i: write ${writeMs.toFixed(0)} ms (${((20 / writeMs) * 1000).toFixed(1)} MB/s), read ${readMs.toFixed(0)} ms (${((20 / readMs) * 1000).toFixed(1)} MB/s)`,
    );
    await noTemps('/work/mb');
    // The channel is still usable afterwards.
    expect(await codeOf(call({ op: 'stat', path: '/work/mb/twenty.bin' }))).toBe('ok');
  }, 120_000);
  it('refuses a write over the limit by closing the channel (exit 2), not by storing it', async () => {
    const fresh = serve();
    await fresh.ready;
    fresh.request({ op: 'write', path: '/work/mb/over.bin' }, Buffer.alloc(MAX_FILE_BYTES + 1)).catch(() => {});
    expect(await fresh.exited).toBe(2);
    expect(await exists('/work/mb/over.bin')).toBe(false);
  }, 60_000);
});
