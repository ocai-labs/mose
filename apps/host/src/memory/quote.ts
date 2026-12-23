/** Quote matching shared by checkpoints (a summary item cites the user's words) and memory tools (a tool call quotes
 * the user's request). Rule: after NFKC and with all whitespace removed, the quote must appear in the source text,
 * and be long enough to mean something (MIN_QUOTE for a checkpoint, more for a request; quotesUser). */

/** The form two texts are compared in: NFKC, no whitespace. */
export const quoteKey = (text: string): string => text.normalize('NFKC').replace(/\s+/gu, '');

/** Strip the quotation marks a model tends to wrap a quote in, and collapse whitespace. */
export const cleanQuote = (text: string): string =>
  text
    .replace(/\s+/gu, ' ')
    .trim()
    .replace(/^["“「『']+|["”」』']+$/gu, '');

/** The shortest quote a checkpoint item may cite (after quoteKey): it only grounds a claim in the cited message, and
 * an unverified item is still kept (untrusted, low), so a short reply like "好的" may carry one. */
export const MIN_QUOTE = 2;

/** The shortest quote of the user's request that a memory tool accepts (after quoteKey): 8 characters, or 4 when it
 * holds CJK characters (each carries more meaning) — unless the quote is the user's whole message. */
export const MIN_REQUEST_QUOTE = 8;
export const MIN_REQUEST_QUOTE_CJK = 4;
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/** Whether `quote` is the user's own words: it appears in one of `texts` (the user's messages of this turn) and is
 * long enough to be a request (MIN_REQUEST_QUOTE, MIN_REQUEST_QUOTE_CJK), or it is one of those messages whole (a
 * short message such as "记住这个"). A host-started turn has no user texts, so nothing quotes the user there. */
export function quotesUser(quote: unknown, texts: readonly string[]): boolean {
  if (typeof quote !== 'string') return false;
  const key = quoteKey(cleanQuote(quote));
  if (!key) return false;
  const keys = texts.map(quoteKey);
  if (keys.includes(key)) return true;
  const min = CJK.test(key) ? MIN_REQUEST_QUOTE_CJK : MIN_REQUEST_QUOTE;
  return key.length >= min && keys.some(text => text.includes(key));
}
