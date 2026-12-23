// Dictation's words for the page: why an utterance failed, the recording's time, and the text going into the message
// field at the caret.
import { t } from '@/lib/i18n.ts';
import type { UtteranceErrorCode } from './utterance.ts';

/** What the user reads for each failure (never the service's own text, which can quote a key). */
export function sttErrorText(code: UtteranceErrorCode): string {
  switch (code) {
    case 'not-configured':
      return t('Dictation needs a speech input model. Pick one in Settings → AI services.');
    case 'no-key':
      return t('The speech-to-text service needs an API key. Add one in Settings → AI services.');
    case 'invalid-key':
      return t('The speech-to-text service did not accept the API key. Check or replace it in Settings → AI services.');
    case 'key-forbidden':
      return t('This API key is not allowed to transcribe audio. Check its permissions.');
    case 'quota':
      return t('The speech-to-text account has no credit left. Check its billing, then try again.');
    case 'rate-limited':
      return t('The speech-to-text service is limiting requests right now. Try again in a moment.');
    case 'timeout':
      return t('Transcription took too long. Try again.');
    case 'network':
      return t('Could not reach the speech-to-text service. Check that it is running, then try again.');
    case 'too-long':
      return t('This recording is too long. Record a shorter one.');
    case 'unreadable':
      return t('The speech-to-text service could not read this recording. Try recording again.');
    case 'no-speech':
      return t('No speech was heard in this recording.');
    case 'model-unavailable':
      return t('The speech-to-text service does not offer this model. Pick another in Settings → AI services.');
    case 'upstream':
      return t('The speech-to-text service could not transcribe this recording right now. Try again.');
    case 'bad-request':
      return t('Mose did not accept this recording. Reload the page, then try again.');
    case 'busy':
      return t('Another recording is still being transcribed. Try again in a moment.');
    case 'closed':
      return t('Lost the connection to Mose. Try again.');
  }
}

/** The failures Settings → AI services fixes: the composer opens it rather than only saying so. */
export const settingsFix = (code: UtteranceErrorCode) => code === 'not-configured' || code === 'no-key';

/** 0:42, 10:00 */
export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/**
 * The message field with dictated text put in at the cursor (replacing a selection; at the end without one), a space
 * keeping it apart from the words on either side, and where the cursor goes after it.
 */
export function insertDictation(
  value: string,
  selectionStart: number | null,
  selectionEnd: number | null,
  text: string,
): { value: string; caret: number } {
  const from = Math.min(selectionStart ?? value.length, value.length);
  const to = Math.max(from, Math.min(selectionEnd ?? from, value.length));
  const before = value.slice(0, from);
  const after = value.slice(to);
  const head = `${before}${spaced(before.at(-1), text[0]) ? ' ' : ''}${text}`;
  return { value: `${head}${spaced(text.at(-1), after[0]) ? ' ' : ''}${after}`, caret: head.length };
}

/** Chinese and Japanese characters, which take no space between them. */
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
/** Chinese and Japanese punctuation (and full-width forms), which take no space on either side. */
const CJK_MARK = /[\u3000-\u303f\uff00-\uffef]/;

/** Whether two pieces of text meeting at these characters need a space between them. */
function spaced(left: string | undefined, right: string | undefined): boolean {
  if (left === undefined || right === undefined || /\s/.test(left) || /\s/.test(right)) return false;
  if (CJK_MARK.test(left) || CJK_MARK.test(right)) return false;
  return !(CJK.test(left) && CJK.test(right));
}

/** A partial transcript split where it may still change: the stable part, then the part that may. */
export function partialParts(text: string, stable: number): { stable: string; unstable: string } {
  const at = Math.max(0, Math.min(stable, text.length));
  return { stable: text.slice(0, at), unstable: text.slice(at) };
}
