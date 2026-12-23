// The host side of the browser-tools runner (packages/browser-tools runner-protocol.ts): one long-lived
// `docker compose exec -T agent-core node /app/browser-tools.mjs --owner=<id>`, line JSON on stdio. Every message
// from the runner is checked before it is believed; page text stays in results and never reaches a log.
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { NeedsUserReason } from '@mose/protocol';
import type { BoxCompose } from '../box/compose.ts';
import type { ToolContent } from '../tools/host-tool.ts';
import { type DetectionEvidence, evidenceOf, type NeedsUserDetail, validDetail } from './needs-user.ts';

export interface ToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}
export interface RunnerResult {
  success: boolean;
  content: ToolContent[];
  /** Base64 JPEG of the page after a successful step, for the card; never the model. */
  thumbnail?: string;
  needsUser?: NeedsUserReason;
  detail?: NeedsUserDetail;
  /** Why the runner's detector asked, for the host log; never the model. */
  evidence?: DetectionEvidence;
}
export interface RunnerClient {
  /** Empty while the runner is down. */
  readonly tools: ToolDescriptor[];
  ready(timeoutMs?: number): Promise<void>;
  /** `signal`: the user wrote or stopped meanwhile; the runner ends the call early and says how far it got. */
  call(tool: string, args: unknown, options?: { signal?: AbortSignal }): Promise<RunnerResult>;
  resume(): Promise<void>;
  close(): Promise<void>;
  /** The browser was restarted (BrowserGuard): reconnect now instead of waiting out a backoff. */
  browserRestarted(): void;
}
export interface RunnerClientOptions {
  compose: BoxCompose;
  readyTimeoutMs?: number;
  startupTimeoutMs?: number;
  callTimeoutMs?: number;
  cancelGraceMs?: number;
  restartDelayMs?: number;
  maxRestartDelayMs?: number;
  /** A call timed out or the runner stopped: the browser itself may be down (BrowserGuard). */
  onTrouble?: () => void;
}

const MAX_LINE = 8 * 1024 * 1024;
const REASONS = new Set<NeedsUserReason>(['captcha', 'blocked', 'login_required', 'unexpected']);
const RUNNER = '/app/browser-tools.mjs';
/** Tools the runner runs for the host but never lists for the model (the sign-in, browser/sign-in.ts). */
const HOST_ONLY = new Set(['browser_login']);
/** A cancelled call the runner did not answer in time. */
export const CALL_ENDED = 'Browser call ended early';
/** A call while the runner starts or recovers. */
export const BROWSER_RECOVERING =
  'The browser is starting or recovering and did not answer. The host restarts it by itself and it usually returns within a minute; nothing is needed from the user. Try again shortly, and if the user is waiting, tell them the browser is coming back.';

const failure = (text: string): RunnerResult => ({ success: false, content: [{ type: 'text', text }] });

// Killing the host-side `docker exec` client does not reliably end the process it started, and agent-core has a
// small pids limit: the box's reaper TERMs every runner with this owner tag, then KILLs survivors.
export const REAPER = '/app/reap.mjs';

interface Pending {
  resolve: (result: RunnerResult) => void;
  timer: ReturnType<typeof setTimeout>;
  grace?: ReturnType<typeof setTimeout>;
  answered?: boolean;
}

function validDescriptors(value: unknown): value is ToolDescriptor[] {
  return (
    Array.isArray(value) &&
    value.every(
      tool =>
        tool &&
        /^browser_[a-z_]+$/.test(tool.name) &&
        typeof tool.description === 'string' &&
        tool.inputSchema &&
        typeof tool.inputSchema === 'object' &&
        !Array.isArray(tool.inputSchema),
    ) &&
    new Set(value.map(tool => tool.name)).size === value.length
  );
}

function validContent(value: unknown): value is ToolContent[] {
  return (
    Array.isArray(value) &&
    value.every(
      item =>
        item &&
        ((item.type === 'text' && typeof item.text === 'string') ||
          (item.type === 'image' &&
            /^image\/[a-zA-Z0-9.+-]+$/.test(item.mediaType) &&
            typeof item.base64 === 'string')),
    )
  );
}

export class BrowserRunnerClient implements RunnerClient {
  tools: ToolDescriptor[] = [];
  readonly #options: RunnerClientOptions;
  readonly #owner = randomBytes(6).toString('hex');
  #child: ChildProcessWithoutNullStreams | undefined;
  #starting: Promise<void> | undefined;
  #restart: ReturnType<typeof setTimeout> | undefined;
  #closed = false;
  #failures = 0;
  #spawned = false;
  #nextId = 1;
  #pending = new Map<number, Pending>();
  #resuming: { resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> } | undefined;
  #resumePromise: Promise<void> | undefined;
  /** The runner's needs-user latch, mirrored: while it holds, calls answer without reaching the runner. */
  #needsUser: Pick<RunnerResult, 'needsUser' | 'detail' | 'evidence' | 'content'> | undefined;

  constructor(options: RunnerClientOptions) {
    this.#options = options;
  }

  get consecutiveFailures(): number {
    return this.#failures;
  }

  async ready(timeoutMs = this.#options.readyTimeoutMs ?? 10_000): Promise<void> {
    if (this.#closed) throw new Error('browser tools closed');
    if (!this.#starting && !this.#child) {
      clearTimeout(this.#restart);
      this.#restart = undefined;
      this.#starting = this.#start().finally(() => {
        this.#starting = undefined;
      });
      this.#starting.catch(() => {});
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.#starting ?? Promise.resolve(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('browser tools ready timed out')), timeoutMs);
        }),
      ]);
      if (this.#closed || !this.#child) throw new Error('browser tools unavailable');
    } finally {
      clearTimeout(timer);
    }
  }

  async call(tool: string, args: unknown, { signal }: { signal?: AbortSignal } = {}): Promise<RunnerResult> {
    if (this.#needsUser) return { ...this.#needsUser, success: false };
    if (signal?.aborted) return failure(CALL_ENDED);
    try {
      await this.ready();
    } catch {
      return failure(BROWSER_RECOVERING);
    }
    if (!HOST_ONLY.has(tool) && !this.tools.some(spec => spec.name === tool)) return failure('Unknown browser tool');
    let cancel: (() => void) | undefined;
    try {
      return await new Promise<RunnerResult>((resolve, reject) => {
        const id = this.#nextId++;
        const timer = setTimeout(() => {
          // A timed-out action may still be running: stop the process before accepting more calls.
          this.#pending.delete(id);
          this.#options.onTrouble?.();
          resolve(failure('Browser tool call timed out'));
          this.#child?.kill();
        }, this.#options.callTimeoutMs ?? 60_000);
        const pending: Pending = { resolve, timer };
        this.#pending.set(id, pending);
        try {
          this.#write({ t: 'call', id, tool, args });
        } catch (error) {
          clearTimeout(timer);
          this.#pending.delete(id);
          reject(error);
          return;
        }
        cancel = () => {
          // The runner answers at once with how far it got; if it is still finishing an earlier action, answer
          // anyway. A late result still latches needs-user.
          try {
            this.#write({ t: 'cancel', id });
          } catch {
            /* the exit handler settles the call */
          }
          pending.grace = setTimeout(() => {
            if (pending.answered) return;
            pending.answered = true;
            resolve(failure(CALL_ENDED));
          }, this.#options.cancelGraceMs ?? 1500);
        };
        signal?.addEventListener('abort', cancel, { once: true });
      });
    } catch {
      return failure(BROWSER_RECOVERING);
    } finally {
      if (cancel) signal?.removeEventListener('abort', cancel);
    }
  }

  async resume(): Promise<void> {
    await this.ready();
    if (this.#resumePromise) return this.#resumePromise;
    this.#resumePromise = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => this.#finishResume(new Error('browser tools resume timed out')), 10_000);
      this.#resuming = { resolve, reject, timer };
    }).finally(() => {
      this.#resumePromise = undefined;
    });
    try {
      this.#write({ t: 'resume' });
    } catch {
      this.#finishResume(new Error('browser tools unavailable'));
    }
    return this.#resumePromise;
  }

  async close(): Promise<void> {
    this.#closed = true;
    clearTimeout(this.#restart);
    this.#finishResume(new Error('browser tools closed'));
    this.#failPending();
    this.#child?.stdin.end();
    this.#child?.kill();
    this.#child = undefined;
    this.tools = [];
    if (this.#spawned) await this.#reap();
  }

  browserRestarted() {
    if (this.#closed || this.#child || this.#starting) return;
    this.#failures = 0;
    void this.ready().catch(() => {});
  }

  /** Best effort: the runner's own stdin watchdog covers a failure here. */
  async #reap(): Promise<void> {
    try {
      const child = this.#options.compose.spawn(['exec', '-T', 'agent-core', 'node', REAPER, `--owner=${this.#owner}`]);
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => {
          child.kill();
          resolve();
        }, 10_000);
        const done = () => {
          clearTimeout(timer);
          resolve();
        };
        child.stdout.resume();
        child.stderr.resume();
        child.once('exit', done);
        child.once('error', done);
      });
    } catch {
      /* docker unavailable */
    }
  }

  #write(message: unknown) {
    const line = JSON.stringify(message);
    if (Buffer.byteLength(line) > MAX_LINE) throw new Error('browser tools message too large');
    if (!this.#child?.stdin.writable) throw new Error('browser tools unavailable');
    this.#child.stdin.write(`${line}\n`);
  }

  async #start(): Promise<void> {
    if (this.#spawned) await this.#reap();
    if (this.#closed) throw new Error('browser tools closed');
    return new Promise<void>((resolveReady, rejectReady) => {
      let child: ChildProcessWithoutNullStreams;
      try {
        child = this.#options.compose.spawn(['exec', '-T', 'agent-core', 'node', RUNNER, `--owner=${this.#owner}`]);
      } catch {
        this.#failures++;
        rejectReady(new Error('browser tools spawn failed'));
        this.#scheduleRestart();
        return;
      }
      this.#child = child;
      this.#spawned = true;
      let buffer = '';
      let ready = false;
      let readyAt = 0;
      let ended = false;
      const timer = setTimeout(() => stop('browser tools startup timed out'), this.#options.startupTimeoutMs ?? 30_000);
      const stop = (message: string) => {
        if (ended) return;
        ended = true;
        clearTimeout(timer);
        // A runner that never got ready, or died right after, counts toward the restart backoff.
        if (!ready || Date.now() - readyAt < 30_000) this.#failures++;
        else this.#failures = 0;
        if (this.#child === child) {
          this.#child = undefined;
          this.tools = [];
        }
        if (!ready) rejectReady(new Error(message));
        this.#failPending();
        this.#finishResume(new Error('browser tools exited'));
        child.kill();
        this.#scheduleRestart();
        if (!this.#closed) this.#options.onTrouble?.();
      };
      const line = (text: string) => {
        const message = JSON.parse(text);
        if (message.t === 'fatal') return stop('browser tools startup failed');
        if (message.t === 'ready' && !ready) {
          if (!validDescriptors(message.tools)) throw new Error();
          this.tools = message.tools.map((tool: ToolDescriptor) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          }));
          ready = true;
          readyAt = Date.now();
          clearTimeout(timer);
          resolveReady();
        } else if (message.t === 'resumed' && ready && this.#resuming) {
          this.#needsUser = undefined;
          this.#finishResume();
        } else if (message.t === 'result' && ready) this.#result(message);
        else stop('browser tools invalid message');
      };
      child.stdin.on('error', () => stop('browser tools stdin closed'));
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        if (ended) return;
        buffer += chunk;
        for (let index = buffer.indexOf('\n'); index >= 0 && !ended; index = buffer.indexOf('\n')) {
          const text = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          if (Buffer.byteLength(text) > MAX_LINE) return stop('browser tools line too large');
          try {
            line(text);
          } catch {
            return stop('browser tools invalid protocol');
          }
        }
        if (Buffer.byteLength(buffer) > MAX_LINE) stop('browser tools line too large');
      });
      // Drain without forwarding: this boundary never puts page content into logs.
      child.stderr.resume();
      child.once('exit', () => stop('browser tools exited'));
      child.once('error', () => stop('browser tools spawn failed'));
    });
  }

  #result(message: Record<string, unknown>) {
    const pending = this.#pending.get(message.id as number);
    if (!pending) return;
    const reason = message.needsUser as NeedsUserReason | undefined;
    if (
      typeof message.success !== 'boolean' ||
      !validContent(message.content) ||
      (message.thumbnail !== undefined &&
        (typeof message.thumbnail !== 'string' || !/^[A-Za-z0-9+/]{4,400000}={0,2}$/.test(message.thumbnail))) ||
      (reason !== undefined && (message.success || !REASONS.has(reason))) ||
      (message.detail !== undefined && reason === undefined)
    )
      throw new Error();
    const detail = message.detail === undefined ? undefined : validDetail(message.detail);
    if (message.detail !== undefined && !detail) throw new Error();
    // Evidence is only for the log: one that fails the check is dropped and the result still counts.
    const evidence = reason ? evidenceOf(message.evidence) : undefined;
    const result: RunnerResult = {
      success: message.success,
      content: message.content,
      ...(message.success && message.thumbnail ? { thumbnail: message.thumbnail as string } : {}),
      ...(reason ? { needsUser: reason } : {}),
      ...(detail ? { detail } : {}),
      ...(evidence ? { evidence } : {}),
    };
    if (reason) this.#needsUser = { needsUser: reason, content: result.content, ...(detail ? { detail } : {}) };
    clearTimeout(pending.timer);
    clearTimeout(pending.grace);
    this.#pending.delete(message.id as number);
    if (!pending.answered) pending.resolve(result);
  }

  #scheduleRestart() {
    if (this.#closed || this.#restart) return;
    const base = this.#options.restartDelayMs ?? 1000;
    const delay = Math.min(
      base * 2 ** Math.max(0, this.#failures - 1),
      Math.max(base, this.#options.maxRestartDelayMs ?? 60_000),
    );
    this.#restart = setTimeout(() => {
      this.#restart = undefined;
      void this.ready().catch(() => {});
    }, delay);
    this.#restart.unref();
  }

  #finishResume(error?: Error) {
    const resuming = this.#resuming;
    if (!resuming) return;
    this.#resuming = undefined;
    clearTimeout(resuming.timer);
    if (error) resuming.reject(error);
    else resuming.resolve();
  }

  #failPending() {
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      clearTimeout(pending.grace);
      if (!pending.answered) pending.resolve(failure('Browser tools exited'));
    }
    this.#pending.clear();
  }
}
