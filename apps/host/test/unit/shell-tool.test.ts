// shell_run without Docker or a model: its input limits, the cwd rule, truncation, redaction and the card, against a
// fake exec; and timeout, stop and steer against the real runner (box/stack/docker/work/shell.mjs) on this machine,
// with a temporary folder standing in for /work.
import { type ChildProcessWithoutNullStreams, execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stackRoot } from '@mose/stack/root';
import { afterAll, describe, expect, it } from 'vitest';
import { Redactor } from '../../src/shared/redact.ts';
import type { TurnScope } from '../../src/tools/host-tool.ts';
import type { StepOutcome } from '../../src/tools/presentation.ts';
import { finishPresentation, startPresentation } from '../../src/tools/presentation.ts';
import { cardCommand } from '../../src/tools/registry.ts';
import {
  BUSY,
  clipStream,
  DEFAULT_TIMEOUT_SECONDS,
  MAX_RUNNING,
  NOT_IN_REVIEW,
  SHELL_TOOL,
  type ShellAnswer,
  STDERR_MAX_CHARS,
  STDOUT_MAX_CHARS,
  shellCwd,
  shellTool,
  UNAVAILABLE,
  USER_MESSAGE_HELD,
} from '../../src/tools/shell.ts';
import { runTool } from '../../src/tools/wrapper.ts';
import { cardScope } from './helpers/card-scope.ts';
import { fakeProcess } from './helpers/fake-box.ts';

const PASSWORD = 'vault-password-8f3k2';
/** A turn scope whose redactor hides PASSWORD (as the vault's saved passwords are), and whose cards are recorded. */
function scopeFor(options: Parameters<typeof cardScope>[0] = {}, extra: Partial<TurnScope> = {}) {
  const harness = cardScope(options);
  const cards: { start: unknown[]; finish: (StepOutcome & { success: boolean })[] } = { start: [], finish: [] };
  const scope: TurnScope = {
    ...harness.scope,
    ...extra,
    redactor: new Redactor([], text => text.split(PASSWORD).join('[hidden]')),
    cards: {
      start: (_id, _tool, input) => cards.start.push(input),
      finish: (_id, _tool, outcome) => cards.finish.push(outcome),
    },
  };
  return { ...harness, scope, cards };
}

/** A fake exec that records the request and answers with `answer` (or nothing, when undefined). */
function fakeExec(answer: (request: Record<string, unknown>) => ShellAnswer | undefined) {
  const requests: Record<string, unknown>[] = [];
  const spawnFake = () => {
    const child = fakeProcess();
    let buffer = '';
    child.stdin.setEncoding('utf8').on('data', (chunk: string) => {
      if (buffer.includes('\n')) return; // a stop line after the request
      buffer += chunk;
      const at = buffer.indexOf('\n');
      if (at < 0) return;
      const request = JSON.parse(buffer.slice(0, at)) as Record<string, unknown>;
      requests.push(request);
      const reply = answer(request);
      setImmediate(() => answerWith(child, reply));
    });
    return child;
  };
  return { spawn: spawnFake, requests };
}

/** Ends a fake exec as a real one does: its output, then 'close' once stdout has ended. */
function answerWith(child: ReturnType<typeof fakeProcess>, reply: ShellAnswer | undefined) {
  child.stdout.once('end', () => child.emit('close', reply ? 0 : 1));
  child.stdout.end(reply ? `${JSON.stringify(reply)}\n` : undefined);
}

const ran = (stdout: string, stderr = '', exitCode = 0): ShellAnswer => ({
  exitCode,
  signal: null,
  stdout: { head: stdout, tail: '', bytes: Buffer.byteLength(stdout) },
  stderr: { head: stderr, tail: '', bytes: Buffer.byteLength(stderr) },
});
const text = (outcome: { content: { type: string; text?: string }[] }) =>
  outcome.content.map(part => part.text ?? '').join('\n');

describe('shell_run input', () => {
  const tool = shellTool({ spawn: () => fakeProcess() });
  const schema = tool.inputSchema as unknown as { safeParse(value: unknown): { success: boolean } };

  it('caps the command and the timeout', () => {
    expect(schema.safeParse({ command: 'ls' }).success).toBe(true);
    expect(schema.safeParse({ command: 'ls', timeoutSeconds: 600 }).success).toBe(true);
    expect(schema.safeParse({ command: 'ls', timeoutSeconds: 601 }).success).toBe(false);
    expect(schema.safeParse({ command: 'ls', timeoutSeconds: 0 }).success).toBe(false);
    expect(schema.safeParse({ command: 'ls', timeoutSeconds: 1.5 }).success).toBe(false);
    expect(schema.safeParse({ command: '' }).success).toBe(false);
    expect(schema.safeParse({ command: 'x'.repeat(20_001) }).success).toBe(false);
  });

  it('keeps cwd in /work, relative paths taken from it', () => {
    expect(shellCwd(undefined)).toBe('/work');
    expect(shellCwd('  ')).toBe('/work');
    expect(shellCwd('/work')).toBe('/work');
    expect(shellCwd('/work/')).toBe('/work');
    expect(shellCwd('project/src')).toBe('/work/project/src');
    expect(shellCwd('/work/a/../b')).toBe('/work/b');
    for (const outside of ['/', '/etc', '/workspace', '/work/../etc', '../etc', 'a/../../tmp', '/tmp'])
      expect(() => shellCwd(outside), outside).toThrow('cwd must be /work or a folder below it');
    expect(() => shellCwd('/work/a\0b')).toThrow();
  });

  it('says in its description what /work holds and that it reaches the internet', () => {
    expect(tool.name).toBe(SHELL_TOOL);
    expect(tool.description).toContain('/work/uploads');
    expect(tool.description).toContain('/work/documents');
    expect(tool.description).toContain('internet');
  });
});

describe('shell_run output', () => {
  const redactor = new Redactor([], value => value.split(PASSWORD).join('[hidden]'));

  it('shows a short stream whole and a long one as its start and end with a marker', () => {
    expect(clipStream({ head: 'hello\n', tail: '', bytes: 6 }, 100, redactor)).toBe('hello\n');
    const long = `${'a'.repeat(500)}MIDDLE${'z'.repeat(500)}`;
    const clipped = clipStream({ head: long, tail: '', bytes: long.length }, 100, redactor);
    expect(clipped.startsWith('a'.repeat(50))).toBe(true);
    expect(clipped.endsWith('z'.repeat(50))).toBe(true);
    expect(clipped).not.toContain('MIDDLE');
    expect(clipped).toContain('[... output truncated: 1,006 bytes in all; this shows the first 50 and the last 50');
    // The runner kept only the head and the tail of a 300,000-byte stream.
    const big = clipStream({ head: 'h'.repeat(65_536), tail: 't'.repeat(65_536), bytes: 300_000 }, 1000, redactor);
    expect(big).toMatch(/^h{500}\n\[\.\.\. output truncated: 300,000 bytes in all/);
    expect(big.endsWith(`\n${'t'.repeat(500)}`)).toBe(true);
  });

  it('hides a secret before cutting, so no part of it is left at the cut', () => {
    // The password straddles the cut point (character 50) of a 100-character view.
    const stream = `${'a'.repeat(45)}${PASSWORD}${'b'.repeat(500)}`;
    const clipped = clipStream({ head: stream, tail: '', bytes: stream.length }, 100, redactor);
    expect(clipped).not.toContain('vault');
    // The cut falls inside the marker, not the password.
    expect(clipped).toMatch(/^a{45}\[hidd\n\[\.\.\. output truncated/);
  });

  it('gives the model the exit code and both streams, secrets hidden, and the card only the command and its end', async () => {
    const exec = fakeExec(() => ran(`token ${PASSWORD}\n`, `warning: ${PASSWORD}\n`, 2));
    const tool = shellTool({ spawn: exec.spawn });
    const { scope, cards } = scopeFor();
    const outcome = await runTool(tool, { command: `curl -u me:${PASSWORD} https://x\nmore` }, 'c1', scope);
    expect(outcome.success).toBe(true);
    expect(text(outcome)).toBe('Exit code: 2\n--- stdout ---\ntoken [hidden]\n--- stderr ---\nwarning: [hidden]');
    expect(JSON.stringify(outcome)).not.toContain(PASSWORD);
    expect(outcome, "the card detail is not the model's").not.toHaveProperty('detail');
    expect(exec.requests).toEqual([
      { command: `curl -u me:${PASSWORD} https://x\nmore`, cwd: '/work', timeoutMs: DEFAULT_TIMEOUT_SECONDS * 1000 },
    ]);
    // The card: its detail is the tool's (first line and the exit), cleaned; no output.
    const finished = cards.finish[0]!;
    expect(finished.status).toBe('done');
    const presentation = finishPresentation(
      startPresentation(SHELL_TOOL, { command: `curl -u me:${PASSWORD} https://x\nmore` }, scope.redactor),
      finished,
      scope.redactor,
    );
    expect(presentation).toEqual({
      title: 'Run a command',
      detail: 'curl -u me:[hidden] https://x … (exit 2)',
      status: 'done',
    });
    expect(JSON.stringify(presentation)).not.toContain('token');
  });

  it('shows the running command on the card, its first line only, secrets hidden', () => {
    const redact = new Redactor([], value => value.split(PASSWORD).join('[hidden]'));
    expect(startPresentation(SHELL_TOOL, { command: `echo ${PASSWORD}\nrm -rf x` }, redact)).toEqual({
      title: 'Run a command',
      detail: 'echo [hidden] …',
      status: 'running',
    });
    expect(cardCommand('x'.repeat(400))).toBe(`${'x'.repeat(160)} …`);
    expect(cardCommand(42)).toBeUndefined();
  });

  it('reports a timed-out command as a failed step with what it printed', async () => {
    const exec = fakeExec(() => ({ ...ran('partial\n'), exitCode: null, signal: 'SIGKILL', killed: 'timeout' }));
    const { scope, cards } = scopeFor();
    const outcome = await runTool(shellTool({ spawn: exec.spawn }), { command: 'make', timeoutSeconds: 5 }, 'c', scope);
    expect(outcome.success).toBe(false);
    expect(text(outcome)).toMatch(/^Timed out after 5 s: the command and everything it started were killed\./);
    expect(text(outcome)).toContain('--- stdout ---\npartial');
    expect(exec.requests[0]).toMatchObject({ timeoutMs: 5000 });
    expect(cards.finish[0]).toMatchObject({ status: 'error', detail: 'make (timed out after 5 s)' });
  });

  it('words what the runner refuses, and an exec that never answers', async () => {
    const { scope } = scopeFor();
    const missing = fakeExec(() => ({ error: 'no such folder: /work/nope' }));
    expect(text(await runTool(shellTool({ spawn: missing.spawn }), { command: 'ls', cwd: 'nope' }, 'c', scope))).toBe(
      'The folder /work/nope does not exist. Create it first, or run in /work.',
    );
    const link = fakeExec(() => ({ error: '/work/l leads outside /work' }));
    expect(text(await runTool(shellTool({ spawn: link.spawn }), { command: 'ls', cwd: 'l' }, 'c', scope))).toContain(
      'leads outside /work',
    );
    const down = fakeExec(() => undefined);
    const outcome = await runTool(shellTool({ spawn: down.spawn }), { command: 'ls' }, 'c', scope);
    expect([outcome.success, text(outcome)]).toEqual([false, UNAVAILABLE]);
  });
});

describe('shell_run rules', () => {
  it('is refused in the morning review, and not run for a call from before a new user message', async () => {
    const exec = fakeExec(() => ran('x'));
    const tool = shellTool({ spawn: exec.spawn });
    const review = scopeFor({ startedBy: 'host' }, { origin: { kind: 'review' } });
    expect(text(await runTool(tool, { command: 'ls' }, 'c', review.scope))).toBe(NOT_IN_REVIEW);
    const held = scopeFor({ held: true });
    const outcome = await runTool(tool, { command: 'ls' }, 'c', held.scope);
    expect([outcome.status, text(outcome)]).toEqual(['cancelled', USER_MESSAGE_HELD]);
    expect(exec.requests).toEqual([]);
    // A scheduled run and a hand-back run it.
    const scheduled = scopeFor({ startedBy: 'host' }, { origin: { kind: 'schedule', scheduleId: 's', runId: 'r' } });
    expect((await runTool(tool, { command: 'ls' }, 'c', scheduled.scope)).success).toBe(true);
  });

  it(`runs at most ${MAX_RUNNING} commands at once`, async () => {
    const children: ReturnType<typeof fakeProcess>[] = [];
    const tool = shellTool({
      spawn: () => {
        const child = fakeProcess();
        children.push(child);
        return child;
      },
    });
    const { scope } = scopeFor();
    const running = Array.from({ length: MAX_RUNNING }, () => runTool(tool, { command: 'sleep 9' }, 'c', scope));
    await new Promise(resolve => setImmediate(resolve));
    expect(text(await runTool(tool, { command: 'ls' }, 'c', scope))).toBe(BUSY);
    for (const child of children) answerWith(child, ran('done'));
    expect((await Promise.all(running)).every(outcome => outcome.success)).toBe(true);
    // Free again.
    const exec = fakeExec(() => ran('ok'));
    expect((await runTool(shellTool({ spawn: exec.spawn }), { command: 'ls' }, 'c', scope)).success).toBe(true);
  });

  it('ends an exec that never answers after its deadline', async () => {
    let killed = false;
    const tool = shellTool({
      spawn: () => {
        const child = fakeProcess();
        const kill = child.kill.bind(child);
        child.kill = (signal?: NodeJS.Signals | number) => {
          killed = true;
          return kill(signal);
        };
        return child;
      },
      killGraceMs: 50,
    });
    const { scope } = scopeFor();
    const outcome = await runTool(tool, { command: 'hang', timeoutSeconds: 1 }, 'c', scope);
    expect(killed).toBe(true);
    expect(text(outcome)).toBe(UNAVAILABLE);
  }, 5000);
});

// The real runner on this machine: bash, process groups and kill, with a temporary folder as /work.
describe.skipIf(process.platform === 'win32')('shell_run with the real runner', () => {
  const root = mkdtempSync(join(tmpdir(), 'mose-shell-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const runner = (): ChildProcessWithoutNullStreams =>
    spawn(process.execPath, [join(stackRoot, 'docker/work/shell.mjs'), '--root', root], { stdio: 'pipe' });
  const tool = shellTool({ spawn: runner, killGraceMs: 2000 });
  /** Processes whose command line has `marker` (a sleep with a unique duration). */
  const alive = (marker: string) => {
    try {
      return execFileSync('pgrep', ['-f', marker], { encoding: 'utf8' }).trim() !== '';
    } catch {
      return false;
    }
  };
  const gone = async (marker: string) => {
    for (let tries = 0; tries < 40 && alive(marker); tries++) await new Promise(resolve => setTimeout(resolve, 50));
    return !alive(marker);
  };

  it('runs bash -lc in /work and returns the exit code and both streams', async () => {
    mkdirSync(join(root, 'project'));
    const { scope } = scopeFor();
    const outcome = await runTool(tool, { command: 'pwd; echo oops >&2; exit 7', cwd: 'project' }, 'c', scope);
    expect(text(outcome)).toBe(`Exit code: 7\n--- stdout ---\n${join(root, 'project')}\n--- stderr ---\noops`);
    expect(text(await runTool(tool, { command: 'true' }, 'c', scope))).toBe('Exit code: 0\n(no output)');
  });

  it('cuts long output to its start and end', async () => {
    const { scope } = scopeFor();
    const outcome = await runTool(
      tool,
      { command: "head -c 400000 /dev/zero | tr '\\0' a; echo; echo END" },
      'c',
      scope,
    );
    const output = text(outcome);
    expect(output).toContain('[... output truncated: 400,005 bytes in all');
    expect(output.endsWith('a\nEND')).toBe(true);
    expect(output.length).toBeLessThan(STDOUT_MAX_CHARS + STDERR_MAX_CHARS + 500);
  });

  it('refuses a cwd that does not exist or leads outside /work by a link', async () => {
    symlinkSync(tmpdir(), join(root, 'out'));
    const { scope } = scopeFor();
    expect(text(await runTool(tool, { command: 'ls', cwd: 'missing' }, 'c', scope))).toContain('does not exist');
    expect(text(await runTool(tool, { command: 'ls', cwd: 'out' }, 'c', scope))).toContain('leads outside /work');
  });

  it('kills the whole process group at the timeout', async () => {
    const { scope } = scopeFor();
    const started = Date.now();
    const outcome = await runTool(
      tool,
      { command: 'echo before; sleep 4243.1 & sleep 4243.2; echo never', timeoutSeconds: 1 },
      'c',
      scope,
    );
    expect(Date.now() - started).toBeLessThan(5000);
    expect(outcome.success).toBe(false);
    expect(text(outcome)).toContain('Timed out after 1 s');
    expect(text(outcome)).toContain('before');
    expect(text(outcome)).not.toContain('never');
    expect(await gone('sleep 4243')).toBe(true);
  });

  it('kills the command when the turn is stopped', async () => {
    const { scope, stop } = scopeFor();
    const call = runTool(tool, { command: 'sleep 4244.1 & sleep 4244.2' }, 'c', scope);
    for (let tries = 0; tries < 40 && !alive('sleep 4244.2'); tries++) await new Promise(r => setTimeout(r, 50));
    expect(alive('sleep 4244.2')).toBe(true);
    stop();
    const outcome = await call;
    expect(outcome.status).toBe('cancelled');
    expect(text(outcome)).toContain('the user stopped the task');
    expect(await gone('sleep 4244')).toBe(true);
  });

  it('kills the command when the user sends a new message (steer)', async () => {
    const { scope, write } = scopeFor();
    const call = runTool(tool, { command: 'sleep 4245.1' }, 'c', scope);
    for (let tries = 0; tries < 40 && !alive('sleep 4245.1'); tries++) await new Promise(r => setTimeout(r, 50));
    write();
    const outcome = await call;
    expect(outcome.status).toBe('cancelled');
    expect(text(outcome)).toContain('the user sent a new message');
    expect(await gone('sleep 4245')).toBe(true);
  });

  it('ends what a finished command left running in the background', async () => {
    const { scope } = scopeFor();
    const outcome = await runTool(tool, { command: 'sleep 4246.1 & echo started' }, 'c', scope);
    expect(text(outcome)).toBe('Exit code: 0\n--- stdout ---\nstarted');
    expect(await gone('sleep 4246')).toBe(true);
  });

  it('hides a saved password the command prints', async () => {
    const { scope } = scopeFor();
    const outcome = await runTool(tool, { command: `echo "pw=${PASSWORD}"; echo ${PASSWORD} >&2` }, 'c', scope);
    expect(JSON.stringify(outcome)).not.toContain(PASSWORD);
  });
});
