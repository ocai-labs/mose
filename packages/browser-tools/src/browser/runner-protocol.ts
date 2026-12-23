import { ZodError } from 'zod';
import {
  BrowserCallEnded,
  type CandidateTrace,
  type DetectionEvidence,
  type ElementTrace,
  NeedsUser,
  type NeedsUserDetail,
  type Tool,
  type ToolDescriptor,
} from '../contracts.ts';
import { BrowserControlError } from './control.ts';
import { BrowserToolError } from './elements.ts';

export const MAX_LINE_BYTES = 8 * 1024 * 1024;
type Call = { t: 'call'; id: number; tool: string; args: Record<string, unknown> };
type Cancel = { t: 'cancel'; id: number };
type Request = Call | Cancel | { t: 'resume' };
type Content = { type: 'text'; text: string } | { type: 'image'; mediaType: 'image/png'; base64: string };
export type RunnerMessage =
  | { t: 'ready'; tools: ToolDescriptor[] }
  | { t: 'fatal'; message: string }
  | { t: 'resumed' }
  | {
      t: 'result';
      id: number;
      success: boolean;
      content: Content[];
      /** Base64 JPEG of the page after a successful step, for the chat's task card; never for the model. */
      thumbnail?: string;
      needsUser?: NeedsUser['reason'];
      detail?: NeedsUserDetail;
      /** Why the detector asked, for the host's takeover log only; never for the model. */
      evidence?: DetectionEvidence;
    };

export interface RunnerConnection {
  session: {
    tools(): Tool[];
    readonly needsUser?: NeedsUser | undefined;
    close(): Promise<void>;
    trustedEndedEarly?(): Promise<unknown[]>;
    trustedThumbnail?(): Promise<string | undefined>;
  };
  closeControl(): void;
}
interface RunnerOptions {
  tools: readonly ToolDescriptor[];
  open(): Promise<RunnerConnection>;
  send(message: RunnerMessage): void | Promise<void>;
  log(message: string): void;
  /** A handback clears the latch; what the agent had waited on is remembered here (HandedBackChecks). */
  handedBack?: { add(needs: NeedsUser | undefined): void };
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function parse(line: Buffer): Request | undefined {
  // Decode only complete lines, including UTF-8 characters split across chunks.
  const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line));
  if (!object(value)) return;
  if (value.t === 'resume') return { t: 'resume' };
  if (value.t === 'cancel' && Number.isSafeInteger(value.id)) return { t: 'cancel', id: value.id as number };
  if (value.t === 'call' && Number.isSafeInteger(value.id) && typeof value.tool === 'string' && object(value.args)) {
    return { t: 'call', id: value.id as number, tool: value.tool, args: value.args };
  }
}
function content(tool: string, outputs: unknown[]): Content[] {
  const value = outputs[0];
  if (
    tool === 'browser_screenshot' &&
    outputs.length === 1 &&
    object(value) &&
    value.type === 'image' &&
    value.mediaType === 'image/png' &&
    typeof value.base64 === 'string'
  ) {
    return [{ type: 'image', mediaType: 'image/png', base64: value.base64 }];
  }
  // Keep page values as data in one compact JSON text item. Never interpret text
  // from a page as protocol, instructions, errors, or logs.
  return [{ type: 'text', text: JSON.stringify(outputs.length === 1 ? value : outputs) }];
}
/** Only trusted facts cross: a valid status, a hostname, a known control code. */
export function needsUserDetail({ status, host, control }: NeedsUserDetail): NeedsUserDetail {
  return {
    ...(Number.isInteger(status) && status! >= 100 && status! <= 599 ? { status } : {}),
    ...(typeof host === 'string' && /^[a-z0-9.:[\]-]{1,253}$/i.test(host) ? { host } : {}),
    ...(control && ['lease', 'revoked', 'intervened'].includes(control) ? { control } : {}),
  };
}
const word = (value: unknown, pattern = /^[\w-]{1,64}$/): value is string =>
  typeof value === 'string' && pattern.test(value);
function elementTrace(value: ElementTrace): ElementTrace | undefined {
  const { style, rect } = value;
  if (!word(value.tag, /^[a-z][a-z0-9-]{0,31}$/) || !style) return undefined;
  const css = (value: unknown) => (word(value, /^[\w .-]{1,32}$/) ? value : '');
  return {
    tag: value.tag,
    ...(word(value.id) ? { id: value.id } : {}),
    ...(Array.isArray(value.classes) && value.classes.length
      ? { classes: value.classes.filter(item => word(item)).slice(0, 8) }
      : {}),
    // An address without query values (a key, or size's value), as the helper writes it.
    ...(word(
      value.src,
      /^https?:\/\/[\w.:[\]-]{1,253}\/[\w/.-]{0,128}(?:\?(?:[\w-]{1,64}|size=[\w-]{1,64})(?:&(?:[\w-]{1,64}|size=[\w-]{1,64})){0,15})?$/,
    )
      ? { src: value.src }
      : {}),
    ...(Array.isArray(value.flags) && value.flags.length
      ? { flags: value.flags.filter(flag => ['hidden', 'inert', 'aria-hidden', 'data-size-invisible'].includes(flag)) }
      : {}),
    style: {
      visibility: css(style.visibility),
      display: css(style.display),
      opacity: css(style.opacity),
      ...(style.contentVisibility ? { contentVisibility: css(style.contentVisibility) } : {}),
    },
    ...(Array.isArray(rect) && rect.length === 4 && rect.every(n => Number.isInteger(n) && Math.abs(n) <= 1e6)
      ? { rect }
      : {}),
  };
}
/** Only the detector's own facts cross, each field checked: never page text (DetectionEvidence). */
export function needsUserEvidence(evidence: DetectionEvidence | undefined): DetectionEvidence | undefined {
  if (!evidence || !['element', 'path', 'text', 'status', 'host'].includes(evidence.rule)) return undefined;
  const candidates = (Array.isArray(evidence.candidates) ? evidence.candidates : [])
    .slice(0, 16)
    .flatMap((candidate): CandidateTrace[] => {
      if (!['challenge', 'password'].includes(candidate?.kind) || !Array.isArray(candidate.chain)) return [];
      const chain = candidate.chain.slice(0, 16).map(elementTrace);
      return chain.every(item => item) && chain.length
        ? [{ kind: candidate.kind, counted: candidate.counted === true, chain: chain as ElementTrace[] }]
        : [];
    });
  return {
    rule: evidence.rule,
    ...(word(evidence.match, /^[a-z' -]{1,64}$/) ? { match: evidence.match } : {}),
    candidates,
  };
}
const WAIT =
  'The user has been asked to take over the browser. Do not call browser tools again in this turn: tell the user briefly what is needed and end your turn. The browser resumes after the user hands control back or replies in chat.';
/** Model-facing: what happened and what to do next, from trusted facts only (never page text). */
export function needsUserText(reason: NeedsUser['reason'], detail: NeedsUserDetail = {}): string {
  const { status, host, control } = needsUserDetail(detail);
  const site = host ?? 'The website';
  const http = status ? ` (HTTP ${status})` : '';
  if (reason === 'captcha') return `${site} shows a CAPTCHA or human-verification check${http}. ${WAIT}`;
  if (reason === 'blocked') return `${site} blocked this automated browser${http}. ${WAIT}`;
  if (reason === 'login_required') return `${site} requires the user to sign in${http}. ${WAIT}`;
  if (control === 'revoked')
    return 'The user took over the browser, so agent input is paused. Do not call browser tools again in this turn; end your turn. The browser resumes after the user hands control back.';
  if (control === 'intervened')
    return 'The user used the browser since your last action and control is being handed back. Take a new screenshot or snapshot before continuing; if browser tools still fail, end your turn.';
  return 'The agent has no browser control lease. Do not call browser tools again in this turn; tell the user the browser could not be controlled and end your turn.';
}

/** Protocol adapter with injected browser and I/O; importing it opens nothing.
 * The byte framer discards oversized lines before parsing or retaining them.
 * Calls and resume share one queue so a handback cannot race an in-flight call.
 */
export class BrowserToolRunner {
  #options: RunnerOptions;
  #connection: RunnerConnection | undefined;
  #needsUser: NeedsUser | undefined;
  #queue = Promise.resolve();
  #parts: Buffer[] = [];
  #bytes = 0;
  #dropping = false;
  #stopped = false;
  #failed = false;
  /** The call being executed, which a cancel ends early. */
  #running: { id: number; controller: AbortController } | undefined;
  /** Cancels for calls still in the queue. */
  #cancelled = new Set<number>();

  constructor(options: RunnerOptions) {
    this.#options = options;
  }

  async start(): Promise<boolean> {
    if (!(await this.#connect())) return false;
    await this.#options.send({
      t: 'ready',
      tools: this.#options.tools.map(tool => ({ ...tool, name: tool.name.replace(/^browser\./, 'browser_') })),
    });
    return true;
  }

  async #connect(): Promise<boolean> {
    try {
      this.#connection = await this.#options.open();
      return true;
    } catch {
      this.#stopped = true;
      this.#failed = true;
      await this.#options.send({ t: 'fatal', message: 'Browser runner could not connect to browser or console' });
      return false;
    }
  }

  write(chunk: Uint8Array): void {
    if (this.#stopped) return;
    const buffer = Buffer.from(chunk);
    for (let start = 0; start < buffer.length; ) {
      const end = buffer.indexOf(10, start);
      const part = buffer.subarray(start, end < 0 ? buffer.length : end);
      if (!this.#dropping) {
        if (this.#bytes + part.length > MAX_LINE_BYTES) {
          this.#parts = [];
          this.#bytes = 0;
          this.#dropping = true;
          this.#options.log('Browser runner ignored an oversized input line');
        } else {
          this.#parts.push(part);
          this.#bytes += part.length;
        }
      }
      if (end < 0) break;
      if (!this.#dropping) this.#line(Buffer.concat(this.#parts, this.#bytes));
      this.#parts = [];
      this.#bytes = 0;
      this.#dropping = false;
      start = end + 1;
    }
  }

  #line(line: Buffer): void {
    let request: Request | undefined;
    try {
      request = parse(line);
    } catch {
      /* Never log the line or parser error. */
    }
    if (!request) {
      this.#options.log('Browser runner ignored a malformed input line');
      return;
    }
    // A cancel cannot wait behind the call it ends.
    if (request.t === 'cancel') {
      if (this.#running?.id === request.id) this.#running.controller.abort();
      else if (this.#cancelled.size < 1024) this.#cancelled.add(request.id);
      return;
    }
    const message = request;
    this.#queue = this.#queue.then(async () => {
      if (!this.#stopped) await this.#handle(message);
    });
    // Transport failures are rethrown by idle/close, with a handler attached now
    // so a rejected write cannot become an unhandled rejection while stdin waits.
    void this.#queue.catch(() => {});
  }

  async #handle(request: Call | { t: 'resume' }): Promise<void> {
    if (request.t === 'resume') {
      const waited = this.#needsUser ?? this.#connection?.session.needsUser;
      await this.#closeConnection();
      if (await this.#connect()) {
        this.#options.handedBack?.add(waited);
        this.#needsUser = undefined;
        await this.#options.send({ t: 'resumed' });
      }
      return;
    }
    const fail = (text: string, needsUser?: NeedsUser) => {
      const detail = needsUserDetail(needsUser?.detail ?? {});
      const evidence = needsUserEvidence(needsUser?.evidence);
      // A failure always says something: an empty text left the model guessing.
      return this.#options.send({
        t: 'result',
        id: request.id,
        success: false,
        content: [{ type: 'text', text: text.trim() || 'Browser tool failed' }],
        ...(needsUser
          ? {
              needsUser: needsUser.reason,
              ...(Object.keys(detail).length ? { detail } : {}),
              ...(evidence ? { evidence } : {}),
            }
          : {}),
      });
    };
    const waiting = (error: NeedsUser) => fail(needsUserText(error.reason, error.detail), error);
    this.#needsUser ??= this.#connection?.session.needsUser;
    if (this.#needsUser) {
      await waiting(this.#needsUser);
      return;
    }
    const tool = this.#connection?.session
      .tools()
      .find(tool => tool.name.replace(/^browser\./, 'browser_') === request.tool);
    if (!tool) {
      await fail('Unknown browser tool');
      return;
    }
    const endedEarly = async () => {
      const outputs = await this.#connection?.session.trustedEndedEarly?.().catch(() => undefined);
      return this.#options.send({
        t: 'result',
        id: request.id,
        success: false,
        content: [
          { type: 'text', text: outputs?.length ? JSON.stringify(outputs[0]) : JSON.stringify({ endedEarly: true }) },
        ],
      });
    };
    if (this.#cancelled.delete(request.id)) {
      await endedEarly();
      return;
    }
    let mapped: Content[];
    const controller = new AbortController();
    this.#running = { id: request.id, controller };
    try {
      const work = tool.execute(request.args, { signal: controller.signal });
      const aborted = new Promise<'ended'>(resolve =>
        controller.signal.addEventListener('abort', () => resolve('ended'), { once: true }),
      );
      if (
        (await Promise.race([
          work.then(
            () => 'done' as const,
            () => 'done' as const,
          ),
          aborted,
        ])) === 'ended'
      ) {
        // Answer now; the call's last step finishes before the next request runs (one control lease at a time).
        await endedEarly();
        await work.catch(error => {
          if (error instanceof NeedsUser) this.#needsUser = error;
        });
        this.#needsUser ??= this.#connection?.session.needsUser;
        return;
      }
      const outputs = await work;
      if (this.#connection?.session.needsUser) throw this.#connection.session.needsUser;
      mapped = content(request.tool, outputs);
    } catch (error) {
      if (error instanceof BrowserCallEnded) {
        await endedEarly();
        return;
      }
      if (error instanceof NeedsUser) {
        this.#needsUser = error;
        await waiting(error);
      } else
        await fail(
          error instanceof ZodError
            ? 'Invalid browser tool arguments'
            : error instanceof BrowserToolError
              ? error.message
              : error instanceof BrowserControlError
                ? `Browser control failed (${error.message}); retry once, then tell the user the browser is unavailable`
                : error instanceof Error && error.name === 'TimeoutError'
                  ? 'The page did not respond in time; take a screenshot or snapshot to see its state, then retry'
                  : 'Browser tool failed',
        );
      return;
    } finally {
      this.#running = undefined;
    }
    // The page as this step left it, for the chat's task card only: a model's own screenshot already shows it.
    const thumbnail =
      request.tool === 'browser_screenshot'
        ? undefined
        : await this.#connection?.session.trustedThumbnail?.().catch(() => undefined);
    await this.#options.send({
      t: 'result',
      id: request.id,
      success: true,
      content: mapped,
      ...(thumbnail ? { thumbnail } : {}),
    });
  }

  async #closeConnection(): Promise<void> {
    const connection = this.#connection;
    this.#connection = undefined;
    if (!connection) return;
    try {
      await connection.session.close();
    } catch {
      this.#options.log('Browser runner could not close browser connection');
    } finally {
      connection.closeControl();
    }
  }

  /** Wait for accepted messages, then release only this runner's CDP/socket clients. */
  async close(): Promise<void> {
    if (this.#bytes || this.#dropping) this.#options.log('Browser runner ignored an unterminated input line');
    this.#parts = [];
    this.#bytes = 0;
    try {
      await this.#queue;
    } finally {
      this.#stopped = true;
      await this.#closeConnection();
    }
  }

  async idle(): Promise<void> {
    await this.#queue;
  }
  get failed(): boolean {
    return this.#failed;
  }
}
