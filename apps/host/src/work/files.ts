// The host's client for the box's file service (box/stack/docker/files.mjs): one long-lived
// `docker compose exec -T files node /app/files.mjs --serve`, framed requests on stdio, started on the first request.
// The `files` container mounts nothing but /work and has no network; it is the host's only way into the work volume.
// Every path is checked here first (paths.ts) and again by the service.
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { encodeFrame, type Frame, FrameReader, MAX_FILE_BYTES } from '@mose/stack/files';
import { workPath } from './paths.ts';

export { MAX_FILE_BYTES };

export type WorkFileErrorCode =
  | 'invalid_request'
  | 'invalid_path'
  | 'not_found'
  | 'forbidden'
  | 'too_large'
  | 'busy'
  | 'conflict'
  | 'exists'
  | 'unavailable';
const errorMessages: Record<WorkFileErrorCode, string> = {
  invalid_request: 'Invalid file request.',
  invalid_path: 'Only files in the workspace can be read or written.',
  not_found: 'This file is not in the workspace.',
  forbidden: 'Folders, symbolic links and other files that are not plain files cannot be read or written.',
  too_large: 'The file is larger than 20 MB.',
  busy: 'The file is being written or there are too many file requests. Try again shortly.',
  conflict: 'The file has changed. Open it again before saving.',
  exists: 'A file with this name already exists.',
  unavailable: 'Workspace files cannot be reached right now. Try again shortly.',
};

/** Messages are English, worded for the page and the model. */
export class WorkFileError extends Error {
  readonly code: WorkFileErrorCode;
  constructor(code: WorkFileErrorCode, message = errorMessages[code]) {
    super(message);
    this.code = code;
  }
}
export const workFileMessage = (code: WorkFileErrorCode) => errorMessages[code];

export interface WorkFileInfo {
  size: number;
  mtimeMs: number;
}
export interface WorkFileContent extends WorkFileInfo {
  bytes: Buffer;
  /** SHA-256 of the bytes, hex. */
  version: string;
}
export interface WorkFileEntry extends WorkFileInfo {
  name: string;
}
export interface WorkFiles {
  read(path: string, signal?: AbortSignal): Promise<WorkFileContent>;
  /** undefined when there is no file at the path. */
  stat(path: string, signal?: AbortSignal): Promise<WorkFileInfo | undefined>;
  /** expectedVersion: 'absent' creates and never replaces; a SHA-256 replaces only that content; omitted, either. */
  write(
    path: string,
    bytes: Uint8Array,
    options?: { expectedVersion?: string; signal?: AbortSignal },
  ): Promise<WorkFileInfo & { version: string }>;
  remove(path: string, signal?: AbortSignal): Promise<void>;
  /** Plain files directly in one folder, newest first; empty when the folder does not exist. */
  list(dir: string, signal?: AbortSignal): Promise<{ entries: WorkFileEntry[]; truncated: boolean }>;
  close(): Promise<void>;
}

export interface BoxWorkFilesOptions {
  /** Starts the service (main.ts: `compose exec -T files node /app/files.mjs --serve`). */
  spawn(): ChildProcessWithoutNullStreams;
  /** How long the service may take to send its ready frame. */
  startupTimeoutMs?: number;
  /** How long one sent request may wait for its answer before the channel is replaced. */
  requestTimeoutMs?: number;
  /** Requests sent and not yet answered; the rest wait in a queue. */
  maxInFlight?: number;
  /** Requests waiting beyond the in-flight cap; more are refused as `busy`. */
  maxQueued?: number;
  /** After a failed start, requests are refused for this long; doubles per consecutive failure. */
  restartDelayMs?: number;
  maxRestartDelayMs?: number;
  log?(line: string): void;
}

type Op = 'read' | 'stat' | 'write' | 'remove' | 'list';
interface Job {
  op: Op;
  path: string;
  expectedVersion?: string;
  bytes?: Uint8Array;
  resolve(frame: Frame): void;
  reject(error: WorkFileError): void;
  signal?: AbortSignal;
  onAbort?: () => void;
  timer?: ReturnType<typeof setTimeout>;
  /** queued: not sent yet; sent: on a channel; done: settled (an aborted job stays on its channel until answered). */
  state: 'queued' | 'sent' | 'done';
  retried: boolean;
}
interface Channel {
  child: ChildProcessWithoutNullStreams;
  reader: FrameReader;
  ready: boolean;
  dead: boolean;
  inflight: Map<number, Job>;
  startTimer?: ReturnType<typeof setTimeout>;
  stderr: string;
}

const VERSION = /^[a-f0-9]{64}$/;
const codes = new Set<string>(Object.keys(errorMessages));
/** Operations that change nothing: safe to send again after the channel died with them in flight. */
const retryable = new Set<Op>(['read', 'stat', 'list']);
const isSize = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isTime = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && (value as number) >= 0;
const noBody = (frame: Frame) => frame.header.body === undefined && frame.body.length === 0;
class BrokenChannel extends Error {}
const broken = (): never => {
  throw new BrokenChannel();
};

/** Whether an answer has the shape its operation promises; anything else means the channel cannot be trusted. */
function validAnswer(job: Job, frame: Frame): boolean {
  const { header, body } = frame;
  const { size, mtimeMs, version } = header;
  switch (job.op) {
    case 'read':
      return (
        isSize(size) &&
        size <= MAX_FILE_BYTES &&
        isTime(mtimeMs) &&
        typeof version === 'string' &&
        VERSION.test(version) &&
        body.length === size
      );
    case 'stat':
      return isSize(size) && isTime(mtimeMs) && noBody(frame);
    case 'write':
      return (
        size === job.bytes?.length &&
        isTime(mtimeMs) &&
        typeof version === 'string' &&
        VERSION.test(version) &&
        noBody(frame)
      );
    case 'remove':
      return noBody(frame);
    case 'list': {
      if (!isSize(header.count) || typeof header.truncated !== 'boolean') return false;
      const entries: unknown = JSON.parse(body.toString('utf8'));
      return (
        Array.isArray(entries) &&
        entries.length === header.count &&
        entries.every(
          entry =>
            entry !== null &&
            typeof entry === 'object' &&
            typeof entry.name === 'string' &&
            entry.name.length > 0 &&
            !/[/\\\0]/.test(entry.name) &&
            isSize(entry.size) &&
            isTime(entry.mtimeMs),
        )
      );
    }
  }
}

export class BoxWorkFiles implements WorkFiles {
  readonly #spawn: () => ChildProcessWithoutNullStreams;
  readonly #startupTimeoutMs: number;
  readonly #requestTimeoutMs: number;
  readonly #maxInFlight: number;
  readonly #maxQueued: number;
  readonly #restartDelayMs: number;
  readonly #maxRestartDelayMs: number;
  readonly #log: (line: string) => void;
  #channel: Channel | undefined;
  #queue: Job[] = [];
  #nextId = 1;
  #failures = 0;
  #retryAt = 0;
  #closed = false;

  constructor(options: BoxWorkFilesOptions) {
    this.#spawn = options.spawn;
    this.#startupTimeoutMs = options.startupTimeoutMs ?? 30_000;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.#maxInFlight = Math.max(1, options.maxInFlight ?? 16);
    this.#maxQueued = Math.max(0, options.maxQueued ?? 64);
    this.#restartDelayMs = options.restartDelayMs ?? 1000;
    this.#maxRestartDelayMs = Math.max(this.#restartDelayMs, options.maxRestartDelayMs ?? 60_000);
    this.#log = options.log ?? (() => {});
  }

  async read(path: string, signal?: AbortSignal): Promise<WorkFileContent> {
    const { header, body } = await this.#request({ op: 'read', path, signal });
    // A small file's bytes may share a larger chunk of the stream; keep only its own.
    const bytes = body.buffer.byteLength > body.length * 2 ? Buffer.from(body) : body;
    return { bytes, size: header.size as number, mtimeMs: header.mtimeMs as number, version: header.version as string };
  }

  async stat(path: string, signal?: AbortSignal): Promise<WorkFileInfo | undefined> {
    try {
      const { header } = await this.#request({ op: 'stat', path, signal });
      return { size: header.size as number, mtimeMs: header.mtimeMs as number };
    } catch (error) {
      if (error instanceof WorkFileError && error.code === 'not_found') return undefined;
      throw error;
    }
  }

  async write(
    path: string,
    bytes: Uint8Array,
    options: { expectedVersion?: string; signal?: AbortSignal } = {},
  ): Promise<WorkFileInfo & { version: string }> {
    const { expectedVersion, signal } = options;
    if (expectedVersion !== undefined && expectedVersion !== 'absent' && !VERSION.test(expectedVersion))
      throw new WorkFileError('invalid_request');
    if (bytes.length > MAX_FILE_BYTES) throw new WorkFileError('too_large');
    const { header } = await this.#request({
      op: 'write',
      path,
      bytes,
      signal,
      ...(expectedVersion !== undefined ? { expectedVersion } : {}),
    });
    return { size: header.size as number, mtimeMs: header.mtimeMs as number, version: header.version as string };
  }

  async remove(path: string, signal?: AbortSignal): Promise<void> {
    await this.#request({ op: 'remove', path, signal });
  }

  async list(dir: string, signal?: AbortSignal): Promise<{ entries: WorkFileEntry[]; truncated: boolean }> {
    try {
      const { header, body } = await this.#request({ op: 'list', path: dir, signal });
      return { entries: JSON.parse(body.toString('utf8')) as WorkFileEntry[], truncated: header.truncated as boolean };
    } catch (error) {
      if (error instanceof WorkFileError && error.code === 'not_found') return { entries: [], truncated: false };
      throw error;
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const job of this.#queue.splice(0)) this.#settle(job, new WorkFileError('unavailable'));
    const channel = this.#channel;
    this.#channel = undefined;
    if (!channel) return;
    channel.dead = true;
    clearTimeout(channel.startTimer);
    for (const job of channel.inflight.values()) {
      clearTimeout(job.timer);
      this.#settle(job, new WorkFileError('unavailable'));
    }
    channel.inflight.clear();
    // End of stdin makes the service exit on its own; the kill covers a client that does not pass it on.
    try {
      channel.child.stdin.end();
    } catch {
      /* already closed */
    }
    channel.child.kill();
  }

  #request(request: {
    op: Op;
    path: string;
    bytes?: Uint8Array;
    expectedVersion?: string;
    signal?: AbortSignal | undefined;
  }): Promise<Frame> {
    const { op, bytes, expectedVersion, signal } = request;
    let path: string;
    try {
      path = workPath(request.path);
    } catch {
      return Promise.reject(new WorkFileError('invalid_path'));
    }
    if (this.#closed || signal?.aborted) return Promise.reject(new WorkFileError('unavailable'));
    // Up to maxInFlight requests on the channel (or waiting for it to start), and maxQueued more behind them.
    const outstanding = this.#queue.length + (this.#channel?.inflight.size ?? 0);
    if (outstanding >= this.#maxInFlight + this.#maxQueued) return Promise.reject(new WorkFileError('busy'));
    return new Promise<Frame>((resolve, reject) => {
      const job: Job = { op, path, resolve, reject, state: 'queued', retried: false };
      if (bytes) job.bytes = bytes;
      if (expectedVersion !== undefined) job.expectedVersion = expectedVersion;
      if (signal) {
        job.signal = signal;
        job.onAbort = () => this.#abort(job);
        signal.addEventListener('abort', job.onAbort, { once: true });
      }
      this.#queue.push(job);
      this.#pump();
    });
  }

  #abort(job: Job) {
    if (job.state === 'queued') {
      const index = this.#queue.indexOf(job);
      if (index >= 0) this.#queue.splice(index, 1);
    }
    // A sent job stays on its channel: its late answer is still read (and checked), then dropped.
    this.#settle(job, new WorkFileError('unavailable'));
  }

  #settle(job: Job, error: WorkFileError | undefined, frame?: Frame) {
    if (job.state === 'done') return;
    job.state = 'done';
    if (job.onAbort) job.signal?.removeEventListener('abort', job.onAbort);
    if (error) job.reject(error);
    else job.resolve(frame!);
  }

  #pump() {
    if (this.#closed) return;
    const channel = this.#channel;
    if (!channel) {
      if (!this.#queue.length) return;
      if (Date.now() < this.#retryAt) {
        for (const job of this.#queue.splice(0)) this.#settle(job, new WorkFileError('unavailable'));
        return;
      }
      this.#start();
      return;
    }
    if (!channel.ready) return;
    while (this.#queue.length && channel.inflight.size < this.#maxInFlight && !channel.dead)
      this.#send(channel, this.#queue.shift()!);
  }

  #send(channel: Channel, job: Job) {
    const id = this.#nextId++;
    const header: Record<string, unknown> = { id, op: job.op, path: job.path };
    if (job.expectedVersion !== undefined) header.expectedVersion = job.expectedVersion;
    let frame: Buffer;
    try {
      frame = encodeFrame(header, job.bytes);
    } catch {
      this.#settle(job, new WorkFileError('invalid_request'));
      return;
    }
    job.state = 'sent';
    channel.inflight.set(id, job);
    job.timer = setTimeout(() => {
      // The service answers in order: whatever holds this request holds everything after it. Replace the channel.
      this.#settle(job, new WorkFileError('unavailable'));
      this.#die(channel, 'a request timed out');
    }, this.#requestTimeoutMs);
    try {
      channel.child.stdin.write(frame);
    } catch {
      this.#die(channel, 'stdin closed');
    }
  }

  #start() {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.#spawn();
    } catch (error) {
      this.#startFailed(`spawn failed: ${(error as Error).message}`);
      return;
    }
    const channel: Channel = {
      child,
      reader: new FrameReader(MAX_FILE_BYTES),
      ready: false,
      dead: false,
      inflight: new Map(),
      stderr: '',
    };
    this.#channel = channel;
    channel.startTimer = setTimeout(() => this.#die(channel, 'startup timed out'), this.#startupTimeoutMs);
    child.stdout.on('data', (chunk: Buffer) => this.#onData(channel, chunk));
    child.stdout.on('error', () => this.#die(channel, 'stdout failed'));
    child.stdin.on('error', () => this.#die(channel, 'stdin closed'));
    // Docker's and Node's own errors only; the service never writes file contents there.
    child.stderr.on('data', (chunk: Buffer) => {
      channel.stderr = (channel.stderr + chunk.toString('utf8')).slice(-1024);
    });
    child.once('exit', code => this.#die(channel, `exited with code ${code}`));
    child.once('error', error => this.#die(channel, `spawn failed: ${error.message}`));
  }

  #startFailed(reason: string) {
    this.#failures++;
    const delay = Math.min(this.#restartDelayMs * 2 ** (this.#failures - 1), this.#maxRestartDelayMs);
    this.#retryAt = Date.now() + delay;
    this.#log(`[work] could not start the file service (${reason}); next try in ${Math.ceil(delay / 1000)} s`);
    for (const job of this.#queue.splice(0)) this.#settle(job, new WorkFileError('unavailable'));
  }

  #onData(channel: Channel, chunk: Buffer) {
    if (channel.dead) return;
    let frames: Frame[];
    try {
      frames = channel.reader.push(chunk);
    } catch {
      this.#die(channel, 'malformed frame');
      return;
    }
    for (const frame of frames) {
      if (channel.dead) return;
      if (!channel.ready) {
        if (Object.keys(frame.header).length !== 1 || frame.header.ready !== 1 || frame.body.length) {
          this.#die(channel, 'no ready frame');
          return;
        }
        channel.ready = true;
        clearTimeout(channel.startTimer);
        this.#failures = 0;
        this.#retryAt = 0;
        this.#log('[work] file service ready');
        this.#pump();
        continue;
      }
      try {
        this.#answer(channel, frame);
      } catch {
        this.#die(channel, 'invalid answer');
        return;
      }
    }
  }

  /** Checks one answer against the request it names; anything unexpected throws, and the channel is replaced. */
  #answer(channel: Channel, frame: Frame) {
    const { header } = frame;
    const id = header.id;
    const job = typeof id === 'number' ? channel.inflight.get(id) : undefined;
    if (!job || typeof header.ok !== 'boolean') return broken();
    let error: WorkFileError | undefined;
    if (header.ok === false) {
      if (typeof header.code !== 'string' || !noBody(frame)) broken();
      error = new WorkFileError(codes.has(header.code as string) ? (header.code as WorkFileErrorCode) : 'unavailable');
    } else if (!validAnswer(job, frame)) broken();
    channel.inflight.delete(id as number);
    clearTimeout(job.timer);
    this.#settle(job, error, frame);
    this.#pump();
  }

  /** The channel is gone: reads are sent again once on a fresh one; writes and removes may have been applied. */
  #die(channel: Channel, reason: string) {
    if (channel.dead) return;
    channel.dead = true;
    clearTimeout(channel.startTimer);
    if (this.#channel === channel) this.#channel = undefined;
    try {
      channel.child.kill();
    } catch {
      /* already gone */
    }
    if (this.#closed) return;
    if (!channel.ready) {
      const detail = channel.stderr.trim().split('\n').at(-1)?.trim();
      this.#startFailed(detail ? `${reason}: ${detail}` : reason);
      return;
    }
    this.#log(`[work] file service channel stopped (${reason})`);
    const again: Job[] = [];
    for (const job of [...channel.inflight.values()]) {
      clearTimeout(job.timer);
      if (job.state === 'done') continue;
      if (retryable.has(job.op) && !job.retried) {
        job.retried = true;
        job.state = 'queued';
        again.push(job);
      } else this.#settle(job, new WorkFileError('unavailable'));
    }
    channel.inflight.clear();
    this.#queue.unshift(...again);
    this.#pump();
  }
}
