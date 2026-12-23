// The batch speech-to-text adapter (stt.ts): it keeps the utterance's PCM and, once it ends, wraps it in a WAV header
// and uploads it to {baseUrl}/audio/transcriptions (OpenAI's multipart API, which Groq and local servers also speak).
// No partial text. The key goes only in the Authorization header
// (none when the service has no key), redirects are not followed (a key never goes on to another host), and only the
// HTTP status and the service's error code are logged, never its text.
import { STT_SAMPLE_RATE } from '@mose/protocol';
import type { SttDeps } from './adapter.ts';
import {
  logWord,
  type SttAdapter,
  SttError,
  type SttOpenOptions,
  type SttService,
  type SttSession,
  upstreamCode,
} from './stt.ts';

export const BATCH_TIMEOUT_MS = 120_000;
/** The most of a service's answer read: a transcript's JSON is far smaller. */
export const MAX_ANSWER_BYTES = 1024 * 1024;

/** The 44-byte header of a WAV file holding `dataBytes` of 16 kHz mono s16le PCM. */
export function wavHeader(dataBytes: number): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write('WAVE', 8, 'latin1');
  header.write('fmt ', 12, 'latin1');
  header.writeUInt32LE(16, 16); // fmt chunk size
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(STT_SAMPLE_RATE, 24);
  header.writeUInt32LE(STT_SAMPLE_RATE * 2, 28); // bytes a second
  header.writeUInt16LE(2, 32); // bytes a frame
  header.writeUInt16LE(16, 34); // bits a sample
  header.write('data', 36, 'latin1');
  header.writeUInt32LE(dataBytes, 40);
  return header;
}

/** The utterance as one WAV file: the header, then the chunks as they came. */
export function wavOf(chunks: readonly Buffer[]): Buffer {
  const bytes = chunks.reduce((total, chunk) => total + chunk.length, 0);
  return Buffer.concat([wavHeader(bytes), ...chunks]);
}

/**
 * A session without partials that keeps the utterance's PCM and, once it ends, hands it to `transcribe` with a signal
 * that stops on abort() or the caller's own signal. After a stop nothing more is kept.
 */
export function bufferedSession(
  options: SttOpenOptions,
  transcribe: (chunks: Buffer[], signal: AbortSignal) => Promise<string>,
): SttSession {
  const chunks: Buffer[] = [];
  const stop = new AbortController();
  const signal = AbortSignal.any([options.signal, stop.signal]);
  return {
    push: pcm => {
      if (!signal.aborted) chunks.push(pcm);
    },
    finish: () => transcribe(chunks, signal),
    abort: () => stop.abort(),
  };
}

/** A Buffer as Blob parts type it (Node's Buffers are never over a SharedArrayBuffer here). */
const part = (bytes: Buffer) => bytes as Uint8Array<ArrayBuffer>;

/** The answer's JSON, read up to MAX_ANSWER_BYTES; undefined past that or when it is not JSON. */
async function readAnswer(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_ANSWER_BYTES) {
      await reader.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return undefined;
  }
}

/** A BCP 47 tag's language (zh-CN → zh), as /audio/transcriptions takes it; undefined for anything else. */
export const isoLanguage = (tag: string | undefined) => {
  const language = tag?.split('-')[0]?.toLowerCase();
  return language && /^[a-z]{2,3}$/.test(language) ? language : undefined;
};

/** What /audio/transcriptions answers: the text, or an error. */
interface Answer {
  text?: unknown;
  error?: { code?: unknown; type?: unknown };
}

export class BatchAdapter implements SttAdapter {
  readonly partials = false;
  readonly #service: SttService;
  readonly #deps: SttDeps;

  constructor(service: SttService, deps: SttDeps) {
    this.#service = service;
    this.#deps = deps;
  }

  open(options: SttOpenOptions): SttSession {
    return bufferedSession(options, (chunks, signal) => this.#transcribe(chunks, options, signal));
  }

  async #transcribe(chunks: Buffer[], options: SttOpenOptions, signal: AbortSignal): Promise<string> {
    const { baseUrl, apiKey } = this.#service;
    const timeout = AbortSignal.timeout(BATCH_TIMEOUT_MS);
    let response: Response;
    try {
      response = await (this.#deps.fetch ?? fetch)(`${baseUrl}/audio/transcriptions`, {
        method: 'POST',
        headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
        body: this.#form(chunks, options),
        signal: AbortSignal.any([signal, timeout]),
        redirect: 'manual',
      });
    } catch {
      throw new SttError(timeout.aborted ? 'timeout' : 'network');
    }
    const body = (await readAnswer(response).catch(() => undefined)) as Answer | undefined;
    if (!response.ok) throw this.#refusal(response.status, body);
    if (timeout.aborted) throw new SttError('timeout');
    // Not JSON, or larger than any transcript's.
    if (body === undefined) throw new SttError('upstream');
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text) throw new SttError('no-speech');
    return text;
  }

  /** The upload: the WAV (its header and the chunks as they came, which the Blob copies once) and the fields. */
  #form(chunks: Buffer[], options: SttOpenOptions): FormData {
    const form = new FormData();
    const bytes = chunks.reduce((total, chunk) => total + chunk.length, 0);
    form.append('file', new Blob([part(wavHeader(bytes)), ...chunks.map(part)], { type: 'audio/wav' }), 'speech.wav');
    form.append('model', this.#service.model);
    form.append('response_format', 'json');
    const language = isoLanguage(options.language);
    if (language) form.append('language', language);
    if (options.hint) form.append('prompt', options.hint);
    return form;
  }

  /** A refusal's code; only its status and a known error code are logged. */
  #refusal(status: number, body: Answer | undefined): SttError {
    const { code, type } = body?.error ?? {};
    const word = logWord(code) || logWord(type);
    this.#deps.log(`[voice] Transcription refused: HTTP ${status}${word ? ` (${word})` : ''}`);
    // The raw fields only tell quota from rate; they are not logged.
    const raw = [code, type].map(field => (typeof field === 'string' ? field.slice(0, 64) : '')).join(' ');
    return new SttError(upstreamCode(status, raw));
  }
}
