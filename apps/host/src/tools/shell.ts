// shell_run: the model's command line. Each call is one `docker compose exec` into the box's `work`
// container (box/stack/docker/work/shell.mjs), as user 1000, running `bash -lc` in /work or a folder below it. The
// container writes only /work and /tmp and reaches the internet with the LAN blocked. The command's process group is
// killed when its time is up, when the turn is stopped and when the user sends a new message (steer). The model gets
// the exit code and the start and end of each stream, secrets hidden; the step card keeps only the command's first
// line and how it ended.
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { posix } from 'node:path';
import { z } from 'zod';
import type { Redactor } from '../shared/redact.ts';
import { type HostTool, ToolError, type ToolOutcome, type TurnScope, textOutcome } from './host-tool.ts';
import { cardCommand } from './registry.ts';

export const SHELL_TOOL = 'shell_run';
export const WORK_ROOT = '/work';
export const DEFAULT_TIMEOUT_SECONDS = 120;
export const MAX_TIMEOUT_SECONDS = 600;
export const MAX_COMMAND_CHARS = 20_000;
/** What the model sees of each stream at most: its start and its end, with a marker between. */
export const STDOUT_MAX_CHARS = 16_000;
export const STDERR_MAX_CHARS = 6_000;
/** Commands running at once, across conversations; more are refused. */
export const MAX_RUNNING = 4;
/** After the deadline, how long the container's own kill may take before the host gives up on the exec. */
const KILL_GRACE_MS = 10_000;

export const NOT_IN_REVIEW = 'shell_run is not available in the morning review.';
export const USER_MESSAGE_HELD =
  'Not run: the user sent a new message. Read it and adjust before running commands again; do not redo work it makes unnecessary.';
export const BUSY = `Not run: ${MAX_RUNNING} commands are already running. Wait for one to finish.`;
export const UNAVAILABLE =
  'The command line is not available right now (the work container did not answer). Try again shortly.';

/** What shell.mjs answers: each stream's first and last bytes and its full length. */
export interface StreamCapture {
  head: string;
  tail: string;
  bytes: number;
}
export interface ShellAnswer {
  exitCode?: number | null;
  signal?: string | null;
  killed?: 'timeout' | 'stopped';
  stdout?: StreamCapture;
  stderr?: StreamCapture;
  error?: string;
}

export interface ShellToolDeps {
  /** Starts one run: `compose exec -T -u 1000:1000 work /usr/local/bin/no-core-dumps node /app/shell.mjs`. */
  spawn(): ChildProcessWithoutNullStreams;
  /** Tests: shorter waits. */
  killGraceMs?: number;
}

/** The working folder in the container: /work, or a folder below it, given absolute or relative to /work. */
export function shellCwd(cwd: string | undefined): string {
  const given = cwd?.trim();
  if (!given) return WORK_ROOT;
  if (given.includes('\0')) throw new ToolError('cwd must be a folder in /work.');
  const path = posix.normalize(posix.isAbsolute(given) ? given : posix.join(WORK_ROOT, given)).replace(/\/+$/, '');
  if (path !== WORK_ROOT && !path.startsWith(`${WORK_ROOT}/`))
    throw new ToolError(`cwd must be ${WORK_ROOT} or a folder below it; the command itself may cd elsewhere.`);
  return path;
}

/**
 * A stream as the model sees it: secrets hidden first (so a cut never leaves part of one), then at most `max`
 * characters, the start and the end with a marker between when it is longer.
 */
export function clipStream(stream: StreamCapture | undefined, max: number, redactor: Redactor): string {
  if (!stream) return '';
  const head = redactor.text(stream.head);
  const tail = redactor.text(stream.tail);
  // shell.mjs sends the whole stream as `head` when it kept all of it.
  if (!stream.tail && head.length <= max) return head;
  const first = head.slice(0, Math.ceil(max / 2));
  const last = (stream.tail ? tail : head).slice(-Math.floor(max / 2));
  return `${first}\n[... output truncated: ${stream.bytes.toLocaleString('en-US')} bytes in all; this shows the first ${first.length.toLocaleString('en-US')} and the last ${last.length.toLocaleString('en-US')} characters ...]\n${last}`;
}

/** The model's text for a finished run. */
export function resultText(answer: ShellAnswer, redactor: Redactor, timeoutSeconds: number, steered: boolean): string {
  const lines: string[] = [];
  if (answer.killed === 'timeout')
    lines.push(
      `Timed out after ${timeoutSeconds} s: the command and everything it started were killed. Output so far is below. For a longer job, pass a larger timeoutSeconds (at most ${MAX_TIMEOUT_SECONDS}).`,
    );
  else if (answer.killed === 'stopped')
    lines.push(
      steered
        ? 'Stopped: the user sent a new message while the command ran, so it and everything it started were killed. Read the message before running it again.'
        : 'Stopped: the user stopped the task, so the command and everything it started were killed.',
    );
  else if (typeof answer.exitCode === 'number') lines.push(`Exit code: ${answer.exitCode}`);
  else lines.push(`Ended by signal ${answer.signal ?? 'unknown'}`);
  const stdout = clipStream(answer.stdout, STDOUT_MAX_CHARS, redactor);
  const stderr = clipStream(answer.stderr, STDERR_MAX_CHARS, redactor);
  if (stdout) lines.push('--- stdout ---', stdout.replace(/\n$/, ''));
  if (stderr) lines.push('--- stderr ---', stderr.replace(/\n$/, ''));
  if (!stdout && !stderr) lines.push('(no output)');
  return lines.join('\n');
}

const parseAnswer = (stdout: string): ShellAnswer | undefined => {
  const line = stdout.trim().split('\n').at(-1);
  if (!line) return undefined;
  try {
    const value: unknown = JSON.parse(line);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as ShellAnswer) : undefined;
  } catch {
    return undefined;
  }
};

const inputSchema = z.object({
  command: z
    .string()
    .min(1)
    .max(MAX_COMMAND_CHARS)
    .describe('The command line, run with bash -lc. Several lines are fine.'),
  cwd: z
    .string()
    .max(1000)
    .optional()
    .describe('Working folder: /work (the default) or a folder below it; a relative path is taken from /work.'),
  timeoutSeconds: z
    .number()
    .int()
    .min(1)
    .max(MAX_TIMEOUT_SECONDS)
    .optional()
    .describe(
      `Seconds before the command is killed. Default ${DEFAULT_TIMEOUT_SECONDS}, at most ${MAX_TIMEOUT_SECONDS}.`,
    ),
});
type ShellInput = z.infer<typeof inputSchema>;

const DESCRIPTION = `Run a command line in your own Linux container (Debian, bash -lc, as an ordinary user) and get its exit code, stdout and stderr. It has Python 3 with pip, Node.js with npm, git, curl, jq, ripgrep (rg), zip and unzip. It reaches the internet but not the user's home network or computer. Only /work (your home folder, kept across restarts) and /tmp (emptied on restart) are writable: pip install --user, npm install -g and files you make there stay. /work also holds the user's attachments (/work/uploads) and your documents (/work/documents); write new files elsewhere in /work. The command runs with no input (stdin is empty) and must not wait for one; background processes it starts end with it. Long output is cut to its start and end. A command is killed after timeoutSeconds, when the user stops the task, or when they send a new message.`;

export function shellTool(deps: ShellToolDeps): HostTool<ShellInput> {
  let running = 0;
  const killGraceMs = deps.killGraceMs ?? KILL_GRACE_MS;

  async function execute(input: ShellInput, scope: TurnScope): Promise<ToolOutcome> {
    const refused = refusal(input, scope, running);
    if (refused) return refused;
    const command = input.command;
    const cwd = shellCwd(input.cwd);
    const timeoutSeconds = input.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
    const userSignal = scope.userSignal();
    running++;
    try {
      const request = { command, cwd, timeoutMs: timeoutSeconds * 1000 };
      const { answer, steered } = await runExec(deps.spawn, request, scope.signal, userSignal, killGraceMs);
      // No answer: stopped before shell.mjs could reply, or the work container is not there.
      if (!answer && !scope.signal.aborted && !steered) throw new ToolError(UNAVAILABLE);
      if (answer?.error) throw new ToolError(answerError(answer.error, cwd));
      return outcome(answer ?? { killed: 'stopped' }, command, timeoutSeconds, steered, scope.redactor);
    } finally {
      running--;
    }
  }

  return {
    name: SHELL_TOOL,
    description: DESCRIPTION,
    inputSchema,
    execute: (input, { scope }) => execute(input, scope),
  };
}

/** Why a call does not run: a refusal the model reads (thrown), or a cancelled step; undefined when it runs. */
function refusal(input: ShellInput, scope: TurnScope, running: number): ToolOutcome | undefined {
  if (scope.origin?.kind === 'review') throw new ToolError(NOT_IN_REVIEW);
  // A call from before a new user message does not run: the model reads the message first.
  if (scope.heldByUserMessage() || scope.userSignal().aborted)
    return textOutcome(false, USER_MESSAGE_HELD, 'cancelled');
  if (scope.signal.aborted) return textOutcome(false, 'Not run: the user stopped the task.', 'cancelled');
  if (!input.command.trim()) throw new ToolError('command is empty.');
  shellCwd(input.cwd);
  if (running >= MAX_RUNNING) throw new ToolError(BUSY);
  return undefined;
}

/**
 * One exec of shell.mjs: the request line, then a stop line when the turn is stopped or the user steers. The
 * container kills the command at its own deadline; the host kills an exec that does not end soon after it, or after a
 * stop.
 */
function runExec(
  spawn: ShellToolDeps['spawn'],
  request: { command: string; cwd: string; timeoutMs: number },
  stopSignal: AbortSignal,
  userSignal: AbortSignal,
  killGraceMs: number,
): Promise<{ answer: ShellAnswer | undefined; steered: boolean }> {
  return new Promise(resolve => {
    const child = spawn();
    let out = '';
    let steered = false;
    let stopTimer: NodeJS.Timeout | undefined;
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      // One JSON line of at most a few hundred KB; anything far larger is not shell.mjs.
      if (out.length < 4 * 1024 * 1024) out += chunk;
    });
    child.stderr.on('data', () => {});
    child.stdin.on('error', () => {});
    const stop = () => {
      if (!child.stdin.writableEnded) child.stdin.end('stop\n');
      stopTimer ??= setTimeout(() => child.kill('SIGKILL'), killGraceMs);
    };
    const onUser = () => {
      steered = true;
      stop();
    };
    stopSignal.addEventListener('abort', stop, { once: true });
    userSignal.addEventListener('abort', onUser, { once: true });
    const deadline = setTimeout(() => child.kill('SIGKILL'), request.timeoutMs + killGraceMs);
    const done = () => {
      clearTimeout(deadline);
      clearTimeout(stopTimer);
      stopSignal.removeEventListener('abort', stop);
      userSignal.removeEventListener('abort', onUser);
      resolve({ answer: parseAnswer(out), steered });
    };
    child.once('error', done);
    child.once('close', done);
    child.stdin.write(`${JSON.stringify(request)}\n`);
  });
}

/** The step's outcome: the model's text, and the card's detail (the command's first line and how it ended). */
function outcome(
  answer: ShellAnswer,
  command: string,
  timeoutSeconds: number,
  steered: boolean,
  redactor: Redactor,
): ToolOutcome {
  const text = resultText(answer, redactor, timeoutSeconds, steered);
  const ending =
    answer.killed === 'timeout'
      ? `timed out after ${timeoutSeconds} s`
      : answer.killed === 'stopped'
        ? 'stopped'
        : typeof answer.exitCode === 'number'
          ? `exit ${answer.exitCode}`
          : `signal ${answer.signal ?? 'unknown'}`;
  const line = cardCommand(command);
  const detail = line ? `${line} (${ending})` : ending;
  if (answer.killed === 'stopped') return { ...textOutcome(false, text, 'cancelled'), detail };
  if (answer.killed === 'timeout') return { ...textOutcome(false, text), detail };
  // A command that ran is a done step whatever its exit code: the model reads the code.
  return { ...textOutcome(true, text), detail };
}

/** shell.mjs's refusal, worded for the model. */
function answerError(error: string, cwd: string): string {
  if (error.startsWith('no such folder')) return `The folder ${cwd} does not exist. Create it first, or run in /work.`;
  if (error.startsWith('not a folder')) return `${cwd} is not a folder.`;
  if (error.includes('outside /work')) return `${cwd} leads outside /work (a link); use a folder in /work.`;
  return UNAVAILABLE;
}
