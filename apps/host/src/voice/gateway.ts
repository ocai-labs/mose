// The gateway speech-to-text adapter (stt.ts): the Vercel AI Gateway's transcription, which is not OpenAI's
// /audio/transcriptions but the AI SDK's own: the Gateway client's transcriptionModel(id) posts the audio as base64
// JSON to {origin}/v4/ai/transcription-model (headers ai-model-id and ai-transcription-model-specification-version),
// called here through the SDK's transcribe. Like batch, the utterance's PCM is kept and sent as one WAV once it ends.
// No partial text (the Gateway's streaming transcription is a WebSocket, for later).
//
// The key goes only to the service's own origin, in the Authorization header the SDK sets; no redirect is followed;
// one try (no SDK retries); only the HTTP status and a known error type are logged, never the Gateway's message.

import type { SttErrorCode } from '@mose/protocol';
import { APICallError, createGateway, transcribe } from 'ai';
import type { SttDeps } from './adapter.ts';
import { BATCH_TIMEOUT_MS, bufferedSession, isoLanguage, wavOf } from './batch.ts';
import {
  logWord,
  type SttAdapter,
  SttError,
  type SttOpenOptions,
  type SttService,
  type SttSession,
  upstreamCode,
} from './stt.ts';

/** The Gateway's AI SDK base under the service's origin (the SDK's default on ai-gateway.vercel.sh). */
export const GATEWAY_SDK_PATH = '/v4/ai';

type ErrorFields = { statusCode?: unknown; type?: unknown; cause?: unknown };

/** The errors in `error`'s cause chain, outermost first. */
function causes(error: unknown): ErrorFields[] {
  const chain: ErrorFields[] = [];
  let current = error;
  while (current && typeof current === 'object' && !chain.includes(current) && chain.length < 8) {
    chain.push(current);
    current = (current as ErrorFields).cause;
  }
  return chain;
}

export class GatewaySttAdapter implements SttAdapter {
  readonly partials = false;
  readonly #service: SttService;
  readonly #deps: SttDeps;

  constructor(service: SttService, deps: SttDeps) {
    this.#service = service;
    this.#deps = deps;
  }

  /** Throws SttError('no-key') when the service has no key. */
  open(options: SttOpenOptions): SttSession {
    const { apiKey } = this.#service;
    // Without one the SDK would look for AI_GATEWAY_API_KEY or a Vercel OIDC token itself.
    if (!apiKey) throw new SttError('no-key');
    return bufferedSession(options, (chunks, signal) => this.#transcribe(apiKey, chunks, options, signal));
  }

  async #transcribe(apiKey: string, chunks: Buffer[], options: SttOpenOptions, signal: AbortSignal): Promise<string> {
    const timeout = AbortSignal.timeout(BATCH_TIMEOUT_MS);
    let text: string;
    try {
      const origin = new URL(this.#service.baseUrl).origin;
      const gateway = createGateway({ apiKey, baseURL: `${origin}${GATEWAY_SDK_PATH}`, fetch: this.#fetch(origin) });
      const result = await transcribe({
        model: gateway.transcriptionModel(this.#service.model),
        audio: wavOf(chunks),
        providerOptions: this.#providerOptions(options),
        maxRetries: 0,
        abortSignal: AbortSignal.any([signal, timeout]),
      });
      text = result.text.trim();
    } catch (error) {
      throw new SttError(timeout.aborted ? 'timeout' : this.#failure(error, signal));
    }
    if (!text) throw new SttError('no-speech');
    return text;
  }

  /** The fetch the SDK is given: only the service's origin, redirects not followed. */
  #fetch(origin: string): typeof fetch {
    const base = this.#deps.fetch ?? fetch;
    return (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (new URL(url).origin !== origin)
        return Promise.reject(new Error('The Gateway is reached only at its address'));
      return base(input, { ...init, redirect: 'manual' });
    };
  }

  /** The language and the hint for the model's own provider, where its options are known (OpenAI's). */
  #providerOptions(options: SttOpenOptions) {
    const provider = this.#service.model.split('/')[0];
    const language = isoLanguage(options.language);
    if (provider !== 'openai' || (!language && !options.hint)) return {};
    return { openai: { ...(language ? { language } : {}), ...(options.hint ? { prompt: options.hint } : {}) } };
  }

  /** A failure's code; a refusal logs its status and a known error type. */
  #failure(error: unknown, signal: AbortSignal): SttErrorCode {
    // Stopped by the user (or the connection), as batch says it.
    if (signal.aborted) return 'network';
    const chain = causes(error);
    // The SDK wraps a fetch that failed in an APICallError without a status (the Gateway's client then in a 500).
    if (chain.some(cause => APICallError.isInstance(cause) && cause.statusCode === undefined)) return 'network';
    const status = chain.map(cause => cause.statusCode).find(value => typeof value === 'number');
    if (typeof status !== 'number') return 'upstream';
    const type = typeof chain[0]?.type === 'string' ? chain[0].type : '';
    const word = logWord(type);
    this.#deps.log(`[voice] Gateway transcription refused: HTTP ${status}${word ? ` (${word})` : ''}`);
    if (type === 'model_not_found') return 'model-unavailable';
    return upstreamCode(status, type);
  }
}
