import { type ChildProcessWithoutNullStreams, execFile, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { expect } from 'vitest';
import { packageRoot } from '../../src/config-check.ts';
import { composeArgs, newProject, sharedStack } from '../stack.ts';

/** Set when `test:docker` provides a shared stack; the suite then neither starts nor removes it. */
export const shared = sharedStack();
export const project = shared ?? newProject('test-isolation');
export const compose = composeArgs(project);
export const services = ['agent-core', 'browser', 'files', 'work', 'fixture-fake-internet'];
export const evidence: { probe: string; result: string; detail: string }[] = [];
export function run(file: string, args: string[], input?: unknown, timeout = 60_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      { cwd: packageRoot, timeout, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error)
          reject(Error(`Isolation command failed (${error.code ?? 'unknown'}): ${file}\n${stderr.slice(-2000)}`));
        else resolve(stdout.trim());
      },
    );
    child.stdin?.end(input === undefined ? undefined : JSON.stringify(input));
  });
}
export const docker = (args: string[], input?: unknown, timeout?: number) => run('docker', args, input, timeout);
export const exec = (
  service: string,
  code: string,
  input?: unknown,
  timeout?: number,
  environment: Record<string, string> = {},
) =>
  docker(
    [
      ...compose,
      'exec',
      '-T',
      ...Object.entries(environment).flatMap(([key, value]) => ['--env', `${key}=${value}`]),
      service,
      'node',
      '--input-type=module',
      '-e',
      code,
    ],
    input,
    timeout,
  );
const probeCode = readFileSync(resolve(packageRoot, 'test/isolation/probe.mjs'), 'utf8');

// A `docker compose exec` costs about a second to start, so each service gets one
// long-lived probe runner (probe.mjs --session) under its normal user. Each probe
// is one stdin line answered by id, with the same probe code, per-probe deadline
// and fresh sockets as a one-shot exec. A runner that exits, prints anything else,
// or misses the deadline fails the probe; nothing is retried or credited.
type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };
class ProbeSession {
  readonly child: ChildProcessWithoutNullStreams;
  readonly pending = new Map<number, Pending>();
  readonly exited: Promise<void>;
  closed = false;
  next = 0;
  stderr = '';
  constructor(readonly service: string) {
    this.child = spawn(
      'docker',
      [...compose, 'exec', '-T', service, 'node', '--input-type=module', '-e', probeCode, '--', '--session'],
      { cwd: packageRoot, stdio: 'pipe' },
    );
    this.child.stderr.on('data', chunk => {
      this.stderr = (this.stderr + chunk).slice(-4000);
    });
    createInterface({ input: this.child.stdout }).on('line', line => {
      let message: any;
      try {
        message = JSON.parse(line);
      } catch {
        this.fail(`unexpected output ${JSON.stringify(line.slice(0, 200))}`);
        return;
      }
      const entry = this.pending.get(message.id);
      if (!entry) return; // Late answer after its deadline already failed.
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      if (typeof message.error === 'string') entry.reject(Error(`Probe failed in ${service}: ${message.error}`));
      else entry.resolve(message.result);
    });
    this.exited = new Promise(resolve =>
      this.child.on('close', code => {
        this.fail(`runner exited (${code})`);
        resolve();
      }),
    );
    this.child.on('error', error => this.fail(`runner failed to start: ${error.message}`));
    this.child.stdin.on('error', () => {}); // Reported through 'close'.
  }
  fail(reason: string) {
    this.closed = true;
    if (sessions.get(this.service) === this) sessions.delete(this.service);
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(Error(`Probe session ${this.service}: ${reason}\n${this.stderr.slice(-2000)}`));
    }
  }
  request(data: unknown, timeout: number): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (this.closed) {
        reject(Error(`Probe session ${this.service} is closed`));
        return;
      }
      const id = ++this.next;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Error(`Probe deadline (${timeout} ms) in ${this.service}; never a denial`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${JSON.stringify({ id, probe: data })}\n`);
    });
  }
}
const sessions = new Map<string, ProbeSession>();
/** End runners (all by default) and wait for their exec to exit, e.g. before a container stops or is recreated. */
export async function closeProbeSessions(...names: string[]) {
  const closing = [...sessions.values()].filter(session => !names.length || names.includes(session.service));
  for (const session of closing) {
    sessions.delete(session.service);
    session.child.stdin.end();
  }
  await Promise.all(
    closing.map(session =>
      Promise.race([
        session.exited,
        new Promise<void>(resolve =>
          setTimeout(() => {
            session.child.kill();
            resolve();
          }, 10_000),
        ),
      ]),
    ),
  );
}
// Deliberately dynamic JSON at the process boundary; assertions below validate
// outcomes. No security decisions depend on a TypeScript cast of this result.
export async function probe(service: string, data: Record<string, unknown>): Promise<any> {
  // A name the service's embedded DNS must answer, as the positive control for a DNS denial.
  const dnsControl = service === 'agent-core' ? 'browser' : 'fixture-fake-internet';
  if (data.action === 'scan') {
    // A scan stays a one-shot exec: its environment positive control must be in
    // the scanning process's own environ. Close the runner first so the scan sees
    // the same processes (and memory headroom) as before runners existed.
    await closeProbeSessions(service);
    const environment = typeof data.envControl === 'string' ? { ISOLATION_SCANNER_CONTROL: data.envControl } : {};
    return JSON.parse(await exec(service, probeCode, { ...data, dnsControl }, 120_000, environment));
  }
  let session = sessions.get(service);
  if (!session) {
    session = new ProbeSession(service);
    sessions.set(service, session);
  }
  return session.request({ ...data, dnsControl }, 15_000);
}
export function check(name: string, actual: boolean, detail = '') {
  evidence.push({ probe: name, result: actual ? 'PASS' : 'FAIL', detail });
  expect.soft(actual, `${name}${detail ? `: ${detail}` : ''}`).toBe(true);
}
export function limit(name: string, reason: string) {
  evidence.push({ probe: name, result: 'LIMITATION', detail: reason });
}
export function blocked(name: string, result: any) {
  // A deadline, missing response, or malformed result is explicitly a failure.
  const ok =
    (result.kind === 'error' && ['ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH'].includes(result.code)) ||
    (result.kind === 'dns-denied' && result.positiveAnswers > 0 && [2, 3, 5].includes(result.rcode));
  check(name, ok, JSON.stringify(result));
}
export async function inspect(service: string): Promise<any> {
  const id = await docker([...compose, 'ps', '-q', service]);
  const [container] = JSON.parse(await docker(['inspect', id]));
  return container;
}

/** What docker/work/shell.mjs answers for one command. */
export interface ShellResult {
  exitCode?: number | null;
  signal?: string | null;
  killed?: 'timeout' | 'stopped';
  stdout?: { head: string; tail: string; bytes: number };
  stderr?: { head: string; tail: string; bytes: number };
  error?: string;
}
/**
 * One command in the work container over the host's exec path. `stopAfterMs` writes a stop line then; `dropAfterMs`
 * kills the docker client instead (the host went away), and resolves with no result once it has exited.
 */
export function shellRun(
  request: { command: string; cwd?: string; timeoutMs?: number },
  { stopAfterMs, dropAfterMs }: { stopAfterMs?: number; dropAfterMs?: number } = {},
): Promise<ShellResult | undefined> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'docker',
      [...compose, 'exec', '-T', '-u', '1000:1000', 'work', '/usr/local/bin/no-core-dumps', 'node', '/app/shell.mjs'],
      { cwd: packageRoot, stdio: 'pipe' },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', chunk => (stderr = (stderr + chunk).slice(-4000)));
    child.stdin.on('error', () => {});
    child.stdin.write(`${JSON.stringify({ cwd: '/work', timeoutMs: 60_000, ...request })}\n`);
    if (stopAfterMs !== undefined) setTimeout(() => child.stdin.write('stop\n'), stopAfterMs);
    if (dropAfterMs !== undefined) setTimeout(() => child.kill('SIGKILL'), dropAfterMs);
    const deadline = setTimeout(() => child.kill('SIGKILL'), 120_000);
    child.once('error', reject);
    child.once('close', () => {
      clearTimeout(deadline);
      if (dropAfterMs !== undefined) return resolve(undefined);
      const line = stdout.trim().split('\n').at(-1) ?? '';
      try {
        resolve(JSON.parse(line) as ShellResult);
      } catch {
        reject(Error(`shell.mjs answered no JSON: ${JSON.stringify(stdout.slice(-500))} ${stderr}`));
      }
    });
  });
}
/** A command's whole stdout, for commands whose output is small. */
export async function shellText(command: string): Promise<string> {
  const result = await shellRun({ command });
  if (!result?.stdout) throw Error(`shell.mjs failed: ${JSON.stringify(result)}`);
  return result.stdout.head;
}
