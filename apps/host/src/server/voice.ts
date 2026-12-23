// /voice: one utterance per connection (packages/protocol voice.ts). The page's first text frame is stt.start; the host
// opens a session on the saved speech-to-text service (voice/adapter.ts) and answers stt.ready, then takes binary
// frames of PCM until stt.end, passing partial text on as stt.partial, and answers stt.final or stt.error before it
// closes. A page that closes early abandons the utterance: the session is aborted and nothing is sent anywhere.
// Reaching STT_MAX_MS of audio (or of time) ends the utterance as stt.end would: what came is still transcribed. A
// service that breaks while the user speaks is answered stt.error at once. Partials are passed on at most every
// PARTIAL_INTERVAL_MS (the latest wins), and a sign-in keeps at most MAX_SOCKETS_PER_SESSION sockets open.
// Dictation only turns speech into text for the page's message field: nothing goes to any conversation.
// Sign-in and origin are checked at the upgrade (http.ts), like /vnc; a session that ends closes its sockets.
import { STT_MAX_MS, SttClientFrameSchema, type SttErrorCode, type SttServerFrame } from '@mose/protocol';
import { type SttDeps, sttAdapter } from '../voice/adapter.ts';
import {
  MAX_PARTIAL_CHARS,
  PCM_BYTES_PER_MS,
  type SttAdapter,
  SttError,
  type SttService,
  type SttSession,
} from '../voice/stt.ts';
import type { WebSocketConnection } from './websocket.ts';

/** The most PCM one utterance may carry (STT_MAX_MS of audio); past it the rest is dropped. */
export const STT_MAX_BYTES = STT_MAX_MS * PCM_BYTES_PER_MS;
/** How long a socket may wait for stt.start. */
export const STT_START_TIMEOUT_MS = 10_000;
/** How long an utterance may run after stt.ready before the host ends it: STT_MAX_MS and some slack. */
export const STT_WALL_MS = STT_MAX_MS + 30_000;
/** /voice sockets one sign-in may have open at once. */
export const MAX_SOCKETS_PER_SESSION = 2;
/** Partials go to the page at most this often; one that waits is replaced by the next. */
export const PARTIAL_INTERVAL_MS = 100;
/** A page with this much unsent skips partials (the next one supersedes them). */
const MAX_PARTIAL_BUFFERED = 1024 * 1024;

export interface VoiceBridgeDeps extends SttDeps {
  /** The saved service with its key; undefined when none is saved; throws SttError (no-key). */
  service(): SttService | undefined;
  /** The adapter for a service (voice/adapter.ts by default; tests pass a fake). */
  adapter?(service: SttService): SttAdapter;
  /** The session is still signed in (checked once a minute). */
  sessionActive(sessionId: string): boolean;
  /** An utterance was transcribed: `ms` of audio on `service` (Settings → Usage). A failed one is not reported. */
  transcribed?(service: SttService, ms: number): void;
}

type Phase = 'waiting' | 'listening' | 'finishing' | 'done';

interface Utterance {
  sessionId: string;
  phase: Phase;
  /** The service it is transcribed on, once stt.start opened a session there. */
  service?: SttService;
  session?: SttSession;
  /** Aborted when the utterance is abandoned or fails. */
  stop: AbortController;
  /** PCM bytes taken, and an odd byte held back until the next frame. */
  bytes: number;
  carry?: Buffer | undefined;
  started: number;
  /** The wait for stt.start, then the utterance's time limit. */
  timer?: ReturnType<typeof setTimeout> | undefined;
  /** The partial waiting for its turn, when the last one went, and the timer that sends it. */
  partial?: { text: string; stable: number } | undefined;
  partialAt: number;
  partialTimer?: ReturnType<typeof setTimeout> | undefined;
}

const codeOf = (error: unknown): SttErrorCode => (error instanceof SttError ? error.code : 'upstream');

const timer = (ms: number, run: () => void) => {
  const handle = setTimeout(run, ms);
  handle.unref();
  return handle;
};

export class VoiceBridge {
  readonly #deps: VoiceBridgeDeps;
  readonly #open = new Map<WebSocketConnection, Utterance>();
  readonly #timer: ReturnType<typeof setInterval>;

  constructor(deps: VoiceBridgeDeps) {
    this.#deps = deps;
    this.#timer = setInterval(() => this.#expire(), 60_000);
    this.#timer.unref();
  }

  get count() {
    return this.#open.size;
  }

  attach(ws: WebSocketConnection, sessionId: string) {
    const open = [...this.#open.values()].filter(utterance => utterance.sessionId === sessionId).length;
    if (open >= MAX_SOCKETS_PER_SESSION) {
      this.#send(ws, { t: 'stt.error', code: 'busy' });
      ws.close(1013, 'too many');
      return;
    }
    const utterance: Utterance = {
      sessionId,
      phase: 'waiting',
      stop: new AbortController(),
      bytes: 0,
      started: Date.now(),
      partialAt: 0,
    };
    this.#open.set(ws, utterance);
    utterance.timer = timer(STT_START_TIMEOUT_MS, () => this.#fail(ws, utterance, 'bad-request'));
    ws.onText = text => this.#text(ws, utterance, text);
    ws.onBinary = data => this.#audio(ws, utterance, data);
    ws.onClose = () => {
      this.#open.delete(ws);
      // Closed before the answer: the utterance is abandoned.
      if (utterance.phase !== 'done') {
        this.#done(utterance);
        utterance.stop.abort();
        utterance.session?.abort();
      }
    };
  }

  closeSession(sessionId: string) {
    for (const [ws, open] of this.#open) if (open.sessionId === sessionId) ws.close(4401, 'signed out');
  }

  close() {
    clearInterval(this.#timer);
    for (const ws of [...this.#open.keys()]) ws.close(1001, 'host stopping');
  }

  #expire() {
    for (const [ws, open] of this.#open) if (!this.#deps.sessionActive(open.sessionId)) ws.close(4401, 'session ended');
  }

  #send(ws: WebSocketConnection, frame: SttServerFrame) {
    ws.send(JSON.stringify(frame));
  }

  /** The utterance is over: its timers stop and a partial still waiting is dropped. */
  #done(utterance: Utterance) {
    utterance.phase = 'done';
    clearTimeout(utterance.timer);
    clearTimeout(utterance.partialTimer);
    utterance.partial = undefined;
  }

  /** Answers stt.error and ends the utterance. */
  #fail(ws: WebSocketConnection, utterance: Utterance, code: SttErrorCode) {
    if (utterance.phase === 'done') return;
    this.#done(utterance);
    utterance.stop.abort();
    utterance.session?.abort();
    this.#deps.log(`[voice] Dictation failed: ${code}`);
    this.#send(ws, { t: 'stt.error', code });
    ws.close(1000, 'done');
  }

  #text(ws: WebSocketConnection, utterance: Utterance, text: string) {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      value = undefined;
    }
    const parsed = SttClientFrameSchema.safeParse(value);
    if (!parsed.success) return this.#fail(ws, utterance, 'bad-request');
    const frame = parsed.data;
    if (frame.t === 'stt.start') {
      if (utterance.phase !== 'waiting') return this.#send(ws, { t: 'stt.error', code: 'busy' });
      return this.#start(ws, utterance, frame.language);
    }
    if (utterance.phase === 'waiting') return this.#fail(ws, utterance, 'bad-request');
    if (utterance.phase === 'listening') void this.#finish(ws, utterance);
  }

  #start(ws: WebSocketConnection, utterance: Utterance, language: string | undefined) {
    clearTimeout(utterance.timer);
    let adapter: SttAdapter;
    try {
      const service = this.#deps.service();
      if (!service) return this.#fail(ws, utterance, 'not-configured');
      adapter = this.#deps.adapter ? this.#deps.adapter(service) : sttAdapter(service, this.#deps);
      const session = adapter.open({ language, signal: utterance.stop.signal });
      utterance.service = service;
      utterance.session = session;
      session.onPartial = (text, stable) => this.#partial(ws, utterance, text, stable);
      session.onError = code => this.#fail(ws, utterance, code);
    } catch (error) {
      return this.#fail(ws, utterance, codeOf(error));
    }
    utterance.phase = 'listening';
    utterance.started = Date.now();
    // Past the longest utterance the host ends it itself, as stt.end would.
    utterance.timer = timer(STT_WALL_MS, () => {
      if (utterance.phase === 'listening') void this.#finish(ws, utterance);
    });
    this.#send(ws, { t: 'stt.ready', partials: adapter.partials });
  }

  #audio(ws: WebSocketConnection, utterance: Utterance, data: Buffer) {
    if (utterance.phase === 'waiting') return this.#fail(ws, utterance, 'bad-request');
    if (utterance.phase !== 'listening' || !utterance.session) return;
    const pcm = utterance.carry ? Buffer.concat([utterance.carry, data]) : data;
    const even = pcm.length - (pcm.length % 2);
    // At the limit the rest is dropped (STT_MAX_BYTES and every push are whole samples) and the utterance ends.
    const take = Math.min(even, STT_MAX_BYTES - utterance.bytes);
    utterance.carry = even < pcm.length ? Buffer.from(pcm.subarray(even)) : undefined;
    if (take > 0) {
      utterance.bytes += take;
      utterance.session.push(pcm.subarray(0, take));
    }
    if (utterance.bytes >= STT_MAX_BYTES) void this.#finish(ws, utterance);
  }

  /** Passes the latest partial on, at most every PARTIAL_INTERVAL_MS. */
  #partial(ws: WebSocketConnection, utterance: Utterance, text: string, stable: number) {
    if (utterance.phase !== 'listening' && utterance.phase !== 'finishing') return;
    const clipped = text.slice(0, MAX_PARTIAL_CHARS);
    utterance.partial = { text: clipped, stable: Math.min(stable, clipped.length) };
    if (utterance.partialTimer) return;
    const send = () => {
      utterance.partialTimer = undefined;
      const partial = utterance.partial;
      utterance.partial = undefined;
      if (!partial || utterance.phase === 'done' || ws.bufferedBytes > MAX_PARTIAL_BUFFERED) return;
      utterance.partialAt = Date.now();
      this.#send(ws, { t: 'stt.partial', ...partial });
    };
    const wait = utterance.partialAt + PARTIAL_INTERVAL_MS - Date.now();
    if (wait <= 0) send();
    else utterance.partialTimer = timer(wait, send);
  }

  async #finish(ws: WebSocketConnection, utterance: Utterance) {
    utterance.phase = 'finishing';
    utterance.carry = undefined;
    const durationMs = Math.round(utterance.bytes / PCM_BYTES_PER_MS);
    let text: string;
    try {
      text = await utterance.session!.finish();
    } catch (error) {
      return this.#fail(ws, utterance, codeOf(error));
    }
    if (utterance.phase !== 'finishing') return;
    this.#done(utterance);
    this.#deps.log(
      `[voice] Dictated ${Math.round(durationMs / 1000)} s of audio in ${Date.now() - utterance.started} ms: ${text.length} characters`,
    );
    try {
      this.#deps.transcribed?.(utterance.service!, durationMs);
    } catch {
      /* counting must not fail the utterance */
    }
    this.#send(ws, { t: 'stt.final', text, durationMs });
    ws.close(1000, 'done');
  }
}
