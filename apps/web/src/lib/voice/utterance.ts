// One utterance over /voice (packages/protocol/src/voice.ts): the socket opens with the session cookie, the page sends
// stt.start and waits for stt.ready, streams binary PCM, sends stt.end and waits for stt.final. Audio that comes before
// stt.ready waits here, so the first words are not lost while the socket opens. Cancel closes the socket: the host
// drops the utterance and nothing is sent anywhere.
import {
  STT_MAX_MS,
  STT_SAMPLE_RATE,
  type SttClientFrame,
  type SttErrorCode,
  type SttPurpose,
  type SttServerFrame,
  SttServerFrameSchema,
} from '@mose/protocol';

/** The part of WebSocket an utterance uses, so tests can drive one. */
export interface VoiceSocketLike {
  binaryType: string;
  readonly readyState: number;
  send(data: string | ArrayBuffer): void;
  close(): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

/** Why an utterance failed: the host's code, or 'closed' when the link to the host went before the answer. */
export type UtteranceErrorCode = SttErrorCode | 'closed';

export class UtteranceError extends Error {
  readonly code: UtteranceErrorCode;
  constructor(code: UtteranceErrorCode) {
    super(code);
    this.code = code;
  }
}

export interface UtteranceResult {
  text: string;
  /** The audio's length, as the host counted it. */
  durationMs: number;
}

export interface UtteranceOptions {
  purpose: SttPurpose;
  /** A BCP 47 hint; absent: whatever is spoken. */
  language?: string;
  /** Opens the socket; a browser WebSocket to /voice on this origin by default. */
  openSocket?: () => VoiceSocketLike;
  /** The host's text so far (only from a service with partials); its first `stable` characters will not change. */
  onPartial?(text: string, stable: number): void;
  /** The most audio it sends (ms): MAX_AUDIO_MS by default. Audio past it is dropped and onFull is called once. */
  maxMs?: number;
  /** The audio reached maxMs: the caller stops recording and ends the utterance. */
  onFull?(): void;
  /** How long to wait for stt.ready, and for stt.final after stt.end. */
  readyTimeoutMs?: number;
  finalTimeoutMs?: number;
}

/** The audio an utterance sends at most: a second under the host's limit, so the page never goes past it. */
export const MAX_AUDIO_MS = STT_MAX_MS - 1000;

/** The bytes of 16 kHz s16le PCM in `ms` (whole samples). */
export const pcmBytesFor = (ms: number) => Math.floor((ms * STT_SAMPLE_RATE) / 1000) * 2;

const OPEN = 1;
const defaultSocket = (): VoiceSocketLike =>
  new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/voice`) as VoiceSocketLike;

/** One frame from the host: a known, well-formed one; undefined for anything else. */
export function decodeSttFrame(data: unknown): SttServerFrame | undefined {
  if (typeof data !== 'string') return;
  try {
    const parsed = SttServerFrameSchema.safeParse(JSON.parse(data));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return;
  }
}

/** A promise with its settle functions outside, and a no-op catch so an unawaited rejection is not reported. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  promise.catch(() => {});
  return { promise, resolve, reject };
}

export class Utterance {
  /** Resolves with whether stt.partial will come, once the host took stt.start. */
  readonly ready: Promise<boolean>;
  /** Resolves with the transcript after end(); rejects with an UtteranceError (also for a failure before end()). */
  readonly result: Promise<UtteranceResult>;
  readonly #socket: VoiceSocketLike;
  readonly #options: UtteranceOptions;
  readonly #ready = deferred<boolean>();
  readonly #result = deferred<UtteranceResult>();
  /** Audio held until stt.ready. */
  #queue: ArrayBuffer[] = [];
  /** Bytes taken so far (sent or held), and how many it takes at most. */
  #bytes = 0;
  readonly #maxBytes: number;
  #isReady = false;
  #ended = false;
  #done = false;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(options: UtteranceOptions) {
    this.#options = options;
    this.#maxBytes = pcmBytesFor(options.maxMs ?? MAX_AUDIO_MS);
    this.ready = this.#ready.promise;
    this.result = this.#result.promise;
    const socket = (options.openSocket ?? defaultSocket)();
    this.#socket = socket;
    socket.binaryType = 'arraybuffer';
    socket.onopen = () => {
      const start: SttClientFrame = {
        t: 'stt.start',
        purpose: options.purpose,
        ...(options.language ? { language: options.language } : {}),
      };
      socket.send(JSON.stringify(start));
    };
    socket.onmessage = event => this.#receive(decodeSttFrame(event.data));
    socket.onerror = () => this.#fail('closed');
    socket.onclose = () => this.#fail('closed');
    this.#wait(options.readyTimeoutMs ?? 15_000);
  }

  /** The audio taken so far, in ms. */
  get audioMs(): number {
    return (this.#bytes / 2 / STT_SAMPLE_RATE) * 1000;
  }

  /**
   * Sends ~100 ms of PCM (16 kHz, mono, s16le), or holds it until the host is ready. Past maxMs the rest is cut off and
   * onFull is called (once), so the host never gets more than it takes, however late the recording stops.
   */
  push(pcm: ArrayBuffer): void {
    if (this.#done || this.#ended) return;
    const room = this.#maxBytes - this.#bytes;
    if (room <= 0) return;
    const taken = pcm.byteLength > room ? pcm.slice(0, room) : pcm;
    this.#bytes += taken.byteLength;
    if (this.#isReady && this.#socket.readyState === OPEN) this.#socket.send(taken);
    else this.#queue.push(taken);
    if (this.#bytes >= this.#maxBytes) this.#options.onFull?.();
  }

  /** The utterance is over: the host transcribes it; the answer comes in `result`. */
  end(): Promise<UtteranceResult> {
    if (!this.#done && !this.#ended) {
      this.#ended = true;
      // Before stt.ready, stt.end goes once the held audio has gone.
      if (this.#isReady) this.#sendEnd();
    }
    return this.result;
  }

  /** Drops the utterance: the socket closes and nothing is transcribed. */
  cancel(): void {
    if (this.#done) return;
    this.#finish();
    this.#ready.reject(new UtteranceError('closed'));
    this.#result.reject(new UtteranceError('closed'));
  }

  #sendEnd() {
    const end: SttClientFrame = { t: 'stt.end' };
    this.#socket.send(JSON.stringify(end));
    this.#wait(this.#options.finalTimeoutMs ?? 120_000);
  }

  #wait(ms: number) {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#fail('timeout'), ms);
  }

  #receive(frame: SttServerFrame | undefined) {
    if (!frame || this.#done) return;
    switch (frame.t) {
      case 'stt.ready': {
        if (this.#isReady) return;
        this.#isReady = true;
        clearTimeout(this.#timer);
        for (const pcm of this.#queue) this.#socket.send(pcm);
        this.#queue = [];
        this.#ready.resolve(frame.partials);
        if (this.#ended) this.#sendEnd();
        return;
      }
      case 'stt.partial':
        this.#options.onPartial?.(frame.text, Math.min(frame.stable, frame.text.length));
        return;
      case 'stt.final':
        this.#finish();
        this.#result.resolve({ text: frame.text, durationMs: frame.durationMs });
        return;
      case 'stt.error':
        this.#fail(frame.code);
        return;
    }
  }

  #fail(code: UtteranceErrorCode) {
    if (this.#done) return;
    this.#finish();
    const error = new UtteranceError(code);
    this.#ready.reject(error);
    this.#result.reject(error);
  }

  #finish() {
    this.#done = true;
    this.#queue = [];
    clearTimeout(this.#timer);
    const socket = this.#socket;
    socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
    socket.close();
  }
}
