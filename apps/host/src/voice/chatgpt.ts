// The chatgpt speech-to-text adapter (stt.ts): the ChatGPT sign-in's own dictation. Like batch, it keeps the
// utterance's PCM and, once it ends, wraps it in a WAV; @mose/chatgpt's transcribe then posts it to
// chatgpt.com/backend-api/transcribe as the signed-in account (the session refreshes the token; nothing here touches
// it). No partial text. Not a published API, and ChatGPT keeps the recording on the account for 30 days: the page says
// both. Only the HTTP status and a known error code are logged, never the backend's text.
import { ChatGptAuthError, type ChatGptSession, ChatGptTranscribeError, transcribe } from '@mose/chatgpt';
import type { SttErrorCode } from '@mose/protocol';
import type { SttDeps } from './adapter.ts';
import { BATCH_TIMEOUT_MS, bufferedSession, wavOf } from './batch.ts';
import { logWord, type SttAdapter, SttError, type SttOpenOptions, type SttSession, upstreamCode } from './stt.ts';

export class ChatGptSttAdapter implements SttAdapter {
  readonly partials = false;
  readonly #deps: SttDeps;

  constructor(deps: SttDeps) {
    this.#deps = deps;
  }

  /** Throws SttError('not-configured') when ChatGPT is not signed in. */
  open(options: SttOpenOptions): SttSession {
    const session = this.#signedIn();
    if (!session) throw new SttError('not-configured');
    return bufferedSession(options, (chunks, signal) => this.#transcribe(session, chunks, options, signal));
  }

  #signedIn(): ChatGptSession | undefined {
    const session = this.#deps.chatgpt;
    return session?.account() ? session : undefined;
  }

  async #transcribe(
    session: ChatGptSession,
    chunks: Buffer[],
    options: SttOpenOptions,
    signal: AbortSignal,
  ): Promise<string> {
    const timeout = AbortSignal.timeout(BATCH_TIMEOUT_MS);
    let text: string;
    try {
      text = await transcribe(session, wavOf(chunks), {
        signal: AbortSignal.any([signal, timeout]),
        language: options.language,
        ...(this.#deps.fetch ? { fetch: this.#deps.fetch } : {}),
      });
    } catch (error) {
      throw new SttError(timeout.aborted ? 'timeout' : this.#failure(error, signal));
    }
    if (!text) throw new SttError('no-speech');
    return text;
  }

  /** A failure's code; a refusal logs its status and a known error code. */
  #failure(error: unknown, signal: AbortSignal): SttErrorCode {
    // Stopped by the user (or the connection): nothing more to say, as batch says it.
    if (signal.aborted) return 'network';
    if (error instanceof ChatGptAuthError) {
      if (error.code === 'network') return 'network';
      if (error.code !== 'expired') return 'upstream';
      // Signed out meanwhile, or the refresh was refused: the account's credential no longer works.
      this.#deps.log('[voice] ChatGPT transcription: the sign-in has ended');
      return 'invalid-key';
    }
    if (!(error instanceof ChatGptTranscribeError)) return 'upstream';
    if (error.code === 'unsupported') return 'not-configured';
    if (error.status === 0) return 'network';
    if (error.code === 'bad-answer') {
      this.#deps.log(`[voice] ChatGPT transcription: HTTP ${error.status} without a transcript`);
      return 'upstream';
    }
    const word = logWord(error.code);
    this.#deps.log(`[voice] ChatGPT transcription refused: HTTP ${error.status}${word ? ` (${word})` : ''}`);
    if (error.status === 429 && /usage_limit/.test(error.code)) return 'quota';
    return upstreamCode(error.status, error.code);
  }
}
