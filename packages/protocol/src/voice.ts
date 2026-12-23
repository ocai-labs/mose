// Voice: how the host turns speech into text (STT) and, later, text into speech (TTS).
//
// Which service listens is Settings → AI services' (services.ts: uses.stt; services.state tells pages whether the
// microphone can listen). /voice is a WebSocket of its own (cookie sign-in, same-origin, like /vnc) for one utterance:
// the page sends stt.start, then binary frames of PCM (16 kHz, mono, signed 16-bit little-endian), then stt.end; the
// host answers stt.ready, stt.partial while it hears (only a service with partials), and stt.final or stt.error; then
// either side closes. Closing early abandons the utterance: nothing is sent anywhere.
import { z } from 'zod';
import { opt, str, tagged } from './shape.ts';

/** The PCM the page sends on /voice: 16 kHz, mono, signed 16-bit little-endian. */
export const STT_SAMPLE_RATE = 16_000;
/** The longest utterance the host takes (the page stops recording at it): 10 minutes. */
export const STT_MAX_MS = 10 * 60_000;
/** The largest binary frame the host takes on /voice: 1 s of PCM is 32 KB, so this is ample. */
export const STT_MAX_FRAME_BYTES = 256 * 1024;

// ── /voice: one utterance per connection ──

/** dictate: the text goes into the message field, nothing is sent. (message and call come later.) */
export const SttPurposeSchema = z.enum(['dictate']);
export type SttPurpose = z.infer<typeof SttPurposeSchema>;

/** Why an utterance failed; the page words each one (never the service's own text, which can quote a key). */
export const SttErrorCodeSchema = z.enum([
  'not-configured', // no speech input service is picked
  'no-key', // the service needs a key and has none
  'invalid-key', // 401
  'key-forbidden', // 403
  'quota', // 429 for billing
  'rate-limited', // 429
  'timeout',
  'network', // the service could not be reached
  'too-long', // past STT_MAX_MS
  'unreadable', // the service could not read the audio (400/415/422)
  'no-speech', // the transcript is empty
  'model-unavailable', // 404
  'upstream', // any other refusal
  'bad-request', // the page broke the /voice protocol
  'busy', // another utterance is already being transcribed on this connection
]);
export type SttErrorCode = z.infer<typeof SttErrorCodeSchema>;

/** Page → host text frames on /voice. */
export const SttClientFrameSchema = z.discriminatedUnion('t', [
  /** First frame. language: a BCP 47 hint; absent: whatever is spoken (the user mixes Chinese and English). */
  tagged('stt.start', { purpose: SttPurposeSchema, language: opt(str.max(16)) }),
  /** The utterance is over: the host transcribes what it has (batch) or flushes the stream. */
  tagged('stt.end', {}),
]);
export type SttClientFrame = z.infer<typeof SttClientFrameSchema>;

/** Host → page text frames on /voice. */
export const SttServerFrameSchema = z.discriminatedUnion('t', [
  /** The host took stt.start: send audio. partials: whether stt.partial will come. */
  tagged('stt.ready', { partials: z.boolean() }),
  /** The text so far; its first `stable` characters (UTF-16 code units) will not change. */
  tagged('stt.partial', { text: str, stable: z.number().int().nonnegative() }),
  /** The whole transcript; durationMs: the audio's length. */
  tagged('stt.final', { text: str, durationMs: z.number().nonnegative() }),
  tagged('stt.error', { code: SttErrorCodeSchema }),
]);
export type SttServerFrame = z.infer<typeof SttServerFrameSchema>;
