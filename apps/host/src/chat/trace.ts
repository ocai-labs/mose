// A bounded record of what the model told the host and what the host told the pages, with times, for a bug report.
// It is kept in memory; MOSE_TRACE_DIR also appends it to one JSONL file per conversation. Image data and secrets are
// never kept.
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * request: the host to the model (a turn's call: its model, how many messages, which tools). model: a part of the
 * model's stream (text, a tool call, a step's end and its tokens). event: the host to the pages (chat.*).
 */
export type TraceKind = 'request' | 'model' | 'event';
export interface TraceFrame {
  at: string;
  kind: TraceKind;
  conversation: string;
  frame: unknown;
}

const LIMIT = 1000;
const MAX_TEXT = 1000;
const SECRET_KEY =
  /base64|image|screenshot|password|cookie|credential|secret|authorization|api_?key|(?:^|_)token$|Token$/i;

/** A copy that can be kept: image data and secret-looking fields left out, long text cut short. */
export function redact(value: unknown, depth = 0): unknown {
  if (typeof value === 'string')
    return value.startsWith('data:') ? '[omitted]' : value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT)}…` : value;
  if (value instanceof Uint8Array) return '[omitted]';
  if (value instanceof Error) return { name: value.name, message: redact(value.message, depth + 1) };
  if (!value || typeof value !== 'object') return value;
  if (depth > 12) return '[omitted]';
  if (Array.isArray(value)) return value.slice(0, 50).map(item => redact(item, depth + 1));
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, SECRET_KEY.test(key) ? '[omitted]' : redact(item, depth + 1)]),
  );
}

export class TraceRecorder {
  #frames: TraceFrame[] = [];
  readonly #limit: number;
  readonly #dir: string | undefined;
  readonly #log: (line: string) => void;
  readonly #now: () => Date;
  #failed = false;
  #made = false;

  constructor(
    options: { dir?: string | undefined; limit?: number; log?: (line: string) => void; now?: () => Date } = {},
  ) {
    this.#dir = options.dir || undefined;
    this.#limit = options.limit ?? LIMIT;
    this.#log = options.log ?? (() => {});
    this.#now = options.now ?? (() => new Date());
  }

  record(kind: TraceKind, conversation: string, frame: unknown) {
    const entry: TraceFrame = { at: this.#now().toISOString(), kind, conversation, frame: redact(frame) };
    this.#frames.push(entry);
    if (this.#frames.length > this.#limit) this.#frames.splice(0, this.#frames.length - this.#limit);
    if (!this.#dir || this.#failed) return;
    try {
      if (!this.#made) mkdirSync(this.#dir, { recursive: true });
      this.#made = true;
      appendFileSync(join(this.#dir, `${conversation.replace(/[^\w.-]/g, '_')}.jsonl`), `${JSON.stringify(entry)}\n`);
    } catch {
      // One line in the log; the in-memory trace goes on.
      this.#failed = true;
      this.#log('[trace] could not write the trace file; keeping the trace in memory only');
    }
  }

  /** The kept frames, oldest first; only one conversation's when given. */
  frames(conversation?: string): TraceFrame[] {
    return this.#frames.filter(frame => conversation === undefined || frame.conversation === conversation);
  }
}
