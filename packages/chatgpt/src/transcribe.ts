// Dictation on a ChatGPT plan: one WAV posted to the backend's transcribeUrl (chatgpt.com/backend-api/transcribe, the
// endpoint ChatGPT's own dictation uses) as multipart field `file`, with the account's token and ChatGPT-Account-Id,
// answered with `{ text, asset_pointer, asset_ttl, asset_format }`. Only `text` is read. Not a published API: the
// backend keeps the recording on the account for asset_ttl (30 days when checked on 2026-12-14).
//
// The token comes from the session (which refreshes it), once more refreshed when the backend refuses it. Redirects
// are not followed, the answer is read up to MAX_TRANSCRIBE_ANSWER_BYTES, and a failure carries only the HTTP status
// and the backend's error code, never its text.

import type { ChatGptSession } from './session.ts';

/** The most of an answer read: a transcript's JSON is far smaller. */
export const MAX_TRANSCRIBE_ANSWER_BYTES = 1024 * 1024;

export interface TranscribeOptions {
  /** Stops the upload; the call then throws the abort error as fetch threw it. */
  signal?: AbortSignal;
  /** A BCP 47 tag; sent as its ISO 639 language (zh-CN → zh). */
  language?: string | undefined;
  /** Replaces the session's fetch (tests). */
  fetch?: typeof fetch;
  /** Sent as `originator`. */
  originator?: string;
}

/**
 * A transcription that failed. status: the backend's HTTP status, or 0 when there was no usable answer (code
 * 'network': not reached; 'unsupported': the backend has no transcribeUrl). code: the backend's error code or type
 * when it sent one (at most 64 characters; it can be anything, so it is for telling quota from rate, not for logs),
 * 'bad-answer' for a 200 that is not a transcript, else ''.
 */
export class ChatGptTranscribeError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(status ? `ChatGPT transcription: HTTP ${status}` : 'ChatGPT transcription: no answer');
    this.status = status;
    this.code = code;
  }
}

type Json = Record<string, unknown>;

const objectOf = (value: unknown) =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : undefined;
const wordOf = (value: unknown) => (typeof value === 'string' ? value.slice(0, 64) : '');

/** A BCP 47 tag's language, lower case; undefined for anything else. */
const isoLanguage = (tag: string | undefined) => {
  const language = tag?.split('-')[0]?.toLowerCase();
  return language && /^[a-z]{2,3}$/.test(language) ? language : undefined;
};

/** The answer's JSON, read up to MAX_TRANSCRIBE_ANSWER_BYTES; undefined past that or when it is not JSON. */
async function readAnswer(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_TRANSCRIBE_ANSWER_BYTES) {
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

/** The error code or type in a refusal's body: `{ error: { code | type } }` or `{ detail: { code } }`. */
function refusalCode(body: unknown): string {
  const error = objectOf(objectOf(body)?.error);
  const detail = objectOf(objectOf(body)?.detail);
  return wordOf(error?.code) || wordOf(error?.type) || wordOf(detail?.code) || wordOf(detail?.type);
}

/** The upload: the WAV, and the language when there is one. */
export function transcribeForm(wav: Buffer, language?: string): FormData {
  const form = new FormData();
  form.append('file', new Blob([wav as Uint8Array<ArrayBuffer>], { type: 'audio/wav' }), 'audio.wav');
  const iso = isoLanguage(language);
  if (iso) form.append('language', iso);
  return form;
}

/**
 * The text spoken in `wav` (trimmed; '' when there was none), transcribed on the signed-in account. Throws
 * ChatGptAuthError when signed out (or the refresh failed), ChatGptTranscribeError when the backend refused or could
 * not be reached, and the abort error when `signal` stopped it.
 */
export async function transcribe(
  session: ChatGptSession,
  wav: Buffer,
  options: TranscribeOptions = {},
): Promise<string> {
  const url = session.backend.transcribeUrl;
  if (!url) throw new ChatGptTranscribeError(0, 'unsupported');
  const fetcher = options.fetch ?? session.fetch;
  const body = transcribeForm(wav, options.language);
  const send = async (force: boolean) => {
    const { accessToken, accountId } = await session.credentials(force);
    try {
      return await fetcher(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${accessToken}`,
          'chatgpt-account-id': accountId,
          originator: options.originator ?? 'mose',
          accept: 'application/json',
        },
        body,
        redirect: 'manual',
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      throw new ChatGptTranscribeError(0, 'network');
    }
  };
  let response = await send(false);
  if (response.status === 401) {
    await response.body?.cancel().catch(() => {});
    response = await send(true);
  }
  const answer = await readAnswer(response).catch(error => {
    if (options.signal?.aborted) throw error;
    return undefined;
  });
  if (!response.ok) throw new ChatGptTranscribeError(response.status, refusalCode(answer));
  const text = objectOf(answer)?.text;
  if (typeof text !== 'string') throw new ChatGptTranscribeError(response.status, 'bad-answer');
  return text.trim();
}
