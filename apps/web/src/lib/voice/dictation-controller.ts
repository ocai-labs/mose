// Dictation, one utterance at a time, without React: start() asks for the microphone, opens
// /voice and streams PCM; partial text comes in the view while the service has it; stop() ends the utterance and hands
// the transcript to onText. cancel() drops it: the socket closes and nothing is transcribed. The recording stops by
// itself once the audio sent reaches maxMs (counted in bytes, so it never goes past the host's limit). A host error
// at any time (also while recording) stops the microphone and goes to onFail at once. use-dictation.ts wraps it.
import { type MicCapture, microphoneError, microphoneProblem, startCapture } from './capture.ts';
import {
  MAX_AUDIO_MS,
  Utterance,
  type UtteranceError,
  type UtteranceErrorCode,
  type UtteranceOptions,
} from './utterance.ts';

export type DictationState =
  | { phase: 'idle' }
  | { phase: 'starting' }
  | { phase: 'recording' }
  | { phase: 'transcribing' };

/** What went wrong: the microphone could not record (reason in words), or the host could not transcribe (its code). */
export type DictationProblem =
  | { kind: 'microphone'; reason: string }
  | { kind: 'transcribe'; code: UtteranceErrorCode };

/** The transcript with how long the audio was and how long the final text took after Stop. */
export interface DictationResult {
  text: string;
  durationMs: number;
  finalMs: number;
}

/** The text so far, from a service with partials; its first `stable` characters will not change. */
export interface PartialText {
  text: string;
  stable: number;
}

/** What the page shows; replaced whole on every change. */
export interface DictationView {
  state: DictationState;
  /** The audio sent so far (ms). */
  elapsed: number;
  /** The live microphone while recording, for the level meter. */
  stream: MediaStream | null;
  partial: PartialText | undefined;
  /** The service shows text while the user speaks. */
  partials: boolean;
}

/** What it is made of; the browser's by default, the tests' own in tests. */
export interface DictationParts {
  openUtterance(options: UtteranceOptions): Utterance;
  startCapture(onChunk: (pcm: ArrayBuffer) => void): Promise<MicCapture>;
  microphoneProblem(): string | undefined;
  now(): number;
}

const browserParts: DictationParts = {
  openUtterance: options => new Utterance(options),
  startCapture,
  microphoneProblem: () => microphoneProblem(),
  now: () => Date.now(),
};

interface Run {
  utterance: Utterance;
  capture?: MicCapture;
  stoppedAt?: number;
}

const IDLE: DictationView = { state: { phase: 'idle' }, elapsed: 0, stream: null, partial: undefined, partials: false };

export class Dictation {
  readonly #onText: (result: DictationResult) => void;
  readonly #onFail: (problem: DictationProblem) => void;
  readonly #maxMs: number;
  readonly #parts: DictationParts;
  #view = IDLE;
  #listeners = new Set<() => void>();
  #active: Run | null = null;

  constructor(
    handlers: { onText(result: DictationResult): void; onFail(problem: DictationProblem): void },
    options: { maxMs?: number | undefined; parts?: Partial<DictationParts> } = {},
  ) {
    this.#onText = handlers.onText;
    this.#onFail = handlers.onFail;
    this.#maxMs = Math.min(options.maxMs ?? MAX_AUDIO_MS, MAX_AUDIO_MS);
    this.#parts = { ...browserParts, ...options.parts };
  }

  getView = (): DictationView => this.#view;
  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  #set(run: Run, change: Partial<DictationView>) {
    if (this.#active !== run) return;
    this.#view = { ...this.#view, ...change };
    for (const listener of this.#listeners) listener();
  }

  /** The run is over (answered, failed or dropped): the microphone goes, the composer is back. */
  #finish(run: Run) {
    run.capture?.close();
    this.#set(run, { state: { phase: 'idle' }, stream: null });
    if (this.#active === run) this.#active = null;
  }

  start = async (): Promise<void> => {
    if (this.#active) return;
    const problem = this.#parts.microphoneProblem();
    if (problem) return this.#onFail({ kind: 'microphone', reason: problem });
    const run: Run = {
      utterance: this.#parts.openUtterance({
        purpose: 'dictate',
        maxMs: this.#maxMs,
        onPartial: (text, stable) => this.#set(run, { partial: { text, stable } }),
        onFull: () => void this.#stopRun(run),
      }),
    };
    this.#active = run;
    this.#view = { ...IDLE, state: { phase: 'starting' } };
    this.#set(run, {});
    this.#follow(run);
    let capture: MicCapture;
    try {
      capture = await this.#parts.startCapture(pcm => {
        run.utterance.push(pcm);
        this.#set(run, { elapsed: run.utterance.audioMs });
      });
    } catch (error) {
      if (this.#active !== run) return;
      this.#finish(run);
      run.utterance.cancel();
      this.#onFail({ kind: 'microphone', reason: microphoneError(error) });
      return;
    }
    if (this.#active !== run) return capture.close();
    run.capture = capture;
    // Full before the microphone was even handed over (a tiny maxMs): stop now.
    if (run.stoppedAt !== undefined) return this.#stopRun(run, true);
    this.#set(run, { state: { phase: 'recording' }, stream: capture.stream });
  };

  /** The utterance's answer, or its failure: either ends the run (a failure while recording stops the mic at once). */
  #follow(run: Run) {
    const { utterance } = run;
    utterance.ready.then(
      partials => this.#set(run, { partials }),
      () => {},
    );
    utterance.result.then(
      result => {
        if (this.#active !== run) return;
        this.#finish(run);
        const finalMs = this.#parts.now() - (run.stoppedAt ?? this.#parts.now());
        this.#onText({ text: result.text, durationMs: result.durationMs, finalMs });
      },
      (error: UtteranceError) => {
        if (this.#active !== run) return;
        this.#finish(run);
        this.#onFail({ kind: 'transcribe', code: error.code });
      },
    );
  }

  stop = (): Promise<void> => (this.#active ? this.#stopRun(this.#active) : Promise.resolve());

  /** Stop recording: the microphone's last audio goes, then the end. again: the stop was asked for before. */
  async #stopRun(run: Run, again = false): Promise<void> {
    if (this.#active !== run || (run.stoppedAt !== undefined && !again)) return;
    run.stoppedAt ??= this.#parts.now();
    // Still opening the microphone: start() comes back here once it has it.
    if (!run.capture) return;
    this.#set(run, { state: { phase: 'transcribing' } });
    await run.capture.stop();
    if (this.#active !== run) return;
    this.#set(run, { stream: null });
    void run.utterance.end();
  }

  cancel = (): void => {
    const run = this.#active;
    if (!run) return;
    this.#finish(run);
    run.utterance.cancel();
  };
}
