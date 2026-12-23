// Speech-to-text: one adapter per protocol, not per vendor. `batch` (batch.ts) uploads the
// whole utterance to an OpenAI-compatible /audio/transcriptions once it ends, `chatgpt` (chatgpt.ts) to the ChatGPT
// sign-in's dictation, `gateway` (gateway.ts) to the Vercel AI Gateway's transcription. An adapter takes PCM (16 kHz,
// mono, s16le); one with partials (none yet: a cloud streaming service would be one) passes text on while the user
// speaks.
// adapter.ts picks one for the saved service.
//
// Failures are SttErrors carrying a protocol code; the page words each code itself, so the host sends only codes and
// logs only HTTP statuses and codes, never a service's own text (it can quote the key).
import { STT_SAMPLE_RATE, type SttErrorCode } from '@mose/protocol';

/** PCM bytes per millisecond of audio (16 kHz, 2 bytes a sample). */
export const PCM_BYTES_PER_MS = (STT_SAMPLE_RATE * 2) / 1000;

export class SttError extends Error {
  readonly code: SttErrorCode;
  constructor(code: SttErrorCode) {
    super(`speech-to-text failed: ${code}`);
    this.code = code;
  }
}

/** One utterance being transcribed. */
export interface SttSession {
  /** PCM, 16 kHz s16le, an even number of bytes. */
  push(pcm: Buffer): void;
  /** The utterance is over: the whole transcript, or an SttError. */
  finish(): Promise<string>;
  /** Abandons the utterance: nothing more is sent anywhere. */
  abort(): void;
  /** The text so far (only an adapter with partials); its first `stable` characters will not change. */
  onPartial?: ((text: string, stable: number) => void) | undefined;
  /** The service failed before finish was called (a stream that broke): the utterance cannot be transcribed. */
  onError?: ((code: SttErrorCode) => void) | undefined;
}

export interface SttOpenOptions {
  /** A BCP 47 hint; absent: whatever is spoken. */
  language?: string | undefined;
  /** Words the user is likely to say (later: from main's recent messages). */
  hint?: string | undefined;
  signal: AbortSignal;
}

export interface SttAdapter {
  /** Whether sessions call onPartial while the user speaks. */
  readonly partials: boolean;
  open(options: SttOpenOptions): SttSession;
}

/**
 * How a service is reached, one adapter each: batch (OpenAI's /audio/transcriptions:
 * OpenAI, Groq, a local service, custom), chatgpt (the ChatGPT sign-in's dictation), gateway (Vercel AI Gateway).
 */
export type SttKind = 'batch' | 'chatgpt' | 'gateway';

/** The service speech input uses, as it is used: its key resolved. kind absent: batch. */
export interface SttService {
  kind?: SttKind | undefined;
  /** The saved service's id (Settings → Usage counts the audio under it); absent in tests. */
  id?: string | undefined;
  baseUrl: string;
  model: string;
  apiKey?: string | undefined;
}

/** The code for a service's HTTP refusal (its status, and its error code or type, which tells quota from rate). */
export function upstreamCode(status: number, code: string): SttErrorCode {
  if (status === 401) return 'invalid-key';
  if (status === 402) return 'quota';
  if (status === 403) return 'key-forbidden';
  if (status === 404) return 'model-unavailable';
  if (status === 413) return 'too-long';
  if (status === 429) return /insufficient_quota|billing/.test(code) ? 'quota' : 'rate-limited';
  if (status === 400 || status === 415 || status === 422) return 'unreadable';
  if (status === 408 || status === 504) return 'timeout';
  return 'upstream';
}

/** The longest partial text passed on to the page (UTF-16 code units). */
export const MAX_PARTIAL_CHARS = 8000;

/**
 * Error codes and types services are known to send (OpenAI's, Groq's, ChatGPT's, the Gateway's). Only these are
 * logged: a service's own field could echo the key.
 */
const KNOWN_WORDS: ReadonlySet<string> = new Set([
  'invalid_api_key',
  'invalid_request_error',
  'authentication_error',
  'permission_error',
  'permission_denied',
  'insufficient_quota',
  'billing_hard_limit_reached',
  'billing_not_active',
  'model_not_found',
  'model_decommissioned',
  'not_found_error',
  'rate_limit_exceeded',
  'requests',
  'tokens',
  'server_error',
  'api_error',
  'overloaded_error',
  'service_unavailable',
  'invalid_value',
  'invalid_file_format',
  'unsupported_value',
  'audio_too_short',
  // ChatGPT's dictation.
  'usage_limit_reached',
  'usage_not_included',
  // The Vercel AI Gateway's error types.
  'not_found',
  'internal_server_error',
  'failed_dependency',
  'forbidden',
  'access_policy_denied',
  'response_error',
  'timeout_error',
]);

/** A service's error code or type, when it is a known one (safe to log), or ''. */
export const logWord = (value: unknown): string => (typeof value === 'string' && KNOWN_WORDS.has(value) ? value : '');
