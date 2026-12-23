// One shell_run command in the work container (the host's apps/host/src/tools/shell.ts):
//   docker compose exec -T -u 1000:1000 work /usr/local/bin/no-core-dumps node /app/shell.mjs
// stdin's first line is the request, {"command", "cwd", "timeoutMs"}. The command runs as `bash -lc` in a process
// group of its own, with stdin closed and a clean environment. Anything more on stdin, or its end (the host stopped
// the run, or its exec went away), kills the group; so does the deadline. When bash exits, whatever it left running in
// its group is killed too. stdout gets exactly one JSON line: the exit code or signal, why it was killed, and of each
// stream its first and last bytes and its full length.
//   node shell.mjs --root <folder>   tests only: <folder> stands in for /work (the host's tests run it without Docker)
import { spawn } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** Kept of each stream: the first HEAD bytes and the last TAIL bytes. The host shows the model far less. */
export const HEAD = 64 * 1024;
export const TAIL = 64 * 1024;
const MAX_REQUEST = 1024 * 1024;
const MAX_TIMEOUT_MS = 60 * 60_000;
/** After bash exits, how long its streams may take to close (a process outside the group can hold them open). */
const DRAIN_MS = 500;

/** Where requests point: /work, or below it. */
const WORK = '/work';
/** The folder /work is on this machine: /work itself, except in tests. */
const at = process.argv.indexOf('--root');
const ROOT = at > 0 && process.argv[at + 1] ? realpathSync(process.argv[at + 1]) : WORK;
const ENV = {
  HOME: ROOT,
  USER: 'work',
  LOGNAME: 'work',
  SHELL: '/bin/bash',
  PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  LANG: 'C.UTF-8',
  TERM: 'dumb',
  PAGER: 'cat',
  GIT_PAGER: 'cat',
  TMPDIR: '/tmp',
};

/** The first and last bytes of a stream and its length. */
export class Capture {
  head = Buffer.alloc(0);
  tail = Buffer.alloc(0);
  bytes = 0;
  push(chunk) {
    this.bytes += chunk.length;
    const room = HEAD - this.head.length;
    if (room > 0) {
      this.head = Buffer.concat([this.head, chunk.subarray(0, room)]);
      chunk = chunk.subarray(room);
    }
    if (chunk.length) this.tail = Buffer.concat([this.tail, chunk]).subarray(-TAIL);
  }
  /** Decoded as UTF-8; when nothing was dropped the whole stream is `head` (no character split in two). */
  result() {
    if (this.bytes <= HEAD + TAIL)
      return { head: Buffer.concat([this.head, this.tail]).toString('utf8'), tail: '', bytes: this.bytes };
    return { head: this.head.toString('utf8'), tail: this.tail.toString('utf8'), bytes: this.bytes };
  }
}

const reply = value =>
  new Promise(resolve => {
    process.stdout.write(`${JSON.stringify(value)}\n`, () => resolve());
  });

/** The request's working folder, or an error text: it must exist and resolve (links followed) to /work or below. */
function workingFolder(cwd) {
  if (typeof cwd !== 'string' || !(cwd === WORK || cwd.startsWith(`${WORK}/`))) return { error: 'cwd outside /work' };
  let real;
  try {
    real = realpathSync(ROOT + cwd.slice(WORK.length));
  } catch {
    return { error: `no such folder: ${cwd}` };
  }
  if (!(real === ROOT || real.startsWith(`${ROOT}/`))) return { error: `${cwd} leads outside /work` };
  if (!statSync(real).isDirectory()) return { error: `not a folder: ${cwd}` };
  return { path: real };
}

function readRequest() {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const onData = chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      const at = buffer.indexOf(10);
      if (at < 0) {
        if (buffer.length > MAX_REQUEST) fail(new Error('request too large'));
        return;
      }
      process.stdin.off('data', onData).off('end', onEnd);
      process.stdin.pause();
      try {
        resolve({ request: JSON.parse(buffer.subarray(0, at).toString('utf8')), rest: buffer.length > at + 1 });
      } catch {
        reject(new Error('request is not JSON'));
      }
    };
    const onEnd = () => fail(new Error('no request'));
    const fail = error => {
      process.stdin.off('data', onData).off('end', onEnd);
      reject(error);
    };
    process.stdin.on('data', onData).on('end', onEnd);
  });
}

async function main() {
  let request;
  let stopEarly;
  try {
    ({ request, rest: stopEarly } = await readRequest());
  } catch (error) {
    await reply({ error: error.message });
    process.exit(2);
  }
  const { command, cwd, timeoutMs } = request ?? {};
  if (typeof command !== 'string' || !command.trim()) {
    await reply({ error: 'no command' });
    process.exit(2);
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    await reply({ error: 'bad timeout' });
    process.exit(2);
  }
  const folder = workingFolder(cwd);
  if (folder.error) {
    await reply({ error: folder.error });
    process.exit(2);
  }

  const stdout = new Capture();
  const stderr = new Capture();
  let killed; // 'timeout' | 'stopped'
  let child;
  try {
    child = spawn('/bin/bash', ['-lc', command], {
      cwd: folder.path,
      env: ENV,
      detached: true, // its own session and process group: the group id is its pid
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    await reply({ error: `could not start bash: ${error.message}` });
    process.exit(2);
  }
  const killGroup = () => {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // The group is gone already.
    }
  };
  const kill = reason => {
    killed ??= reason;
    killGroup();
  };
  child.stdout.on('data', chunk => stdout.push(chunk));
  child.stderr.on('data', chunk => stderr.push(chunk));
  const timer = setTimeout(() => kill('timeout'), timeoutMs);
  // Control: any further input, or stdin's end, stops the run.
  process.stdin.resume();
  process.stdin.on('data', () => kill('stopped'));
  process.stdin.on('end', () => kill('stopped'));
  process.stdin.on('error', () => kill('stopped'));
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => kill('stopped'));
  if (stopEarly) kill('stopped');

  const spawned = await new Promise(resolve => {
    child.once('spawn', () => resolve(true));
    child.once('error', error => resolve(error));
  });
  if (spawned !== true) {
    clearTimeout(timer);
    await reply({ error: `could not start bash: ${spawned.message}` });
    process.exit(2);
  }
  const [code, signal] = await new Promise(resolve => child.once('exit', (...result) => resolve(result)));
  clearTimeout(timer);
  // Background jobs bash left in its group end with the command.
  killGroup();
  const closed = stream => new Promise(resolve => (stream.closed ? resolve() : stream.once('close', resolve)));
  await Promise.race([
    Promise.all([closed(child.stdout), closed(child.stderr)]),
    new Promise(resolve => setTimeout(resolve, DRAIN_MS)),
  ]);
  child.stdout.destroy();
  child.stderr.destroy();
  await reply({
    exitCode: code,
    signal,
    ...(killed ? { killed } : {}),
    stdout: stdout.result(),
    stderr: stderr.result(),
  });
  process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
