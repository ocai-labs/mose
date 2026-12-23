// Links the user writes: the first http(s) URL in the composer's text gets an Open Graph card inside the
// composer, which the user may dismiss with its ×; the send's `links` names the URLs whose card the user kept, and the
// sent message shows one card per link after its bubble, on the user's side. One pure function picks the composer's
// URL; fixtures/links/composer.json holds the cases it is tested against, so another client can port it and read the
// same file. No dependencies, no URL parsing: only the string rules below.

/** A message keeps at most this many links; the composer offers one card, so in practice a send has one. */
export const MAX_SENT_LINKS = 4;

/** Where a URL in the user's text starts: http:// or https://, any case. */
const START = /https?:\/\//gi;
/** What ends a URL in the user's text: whitespace, `<`, `>`, and CJK punctuation (a URL glued to a Chinese sentence). */
const END = /[\s<>。，、；：！？（）「」『』【】〔〕《》〈〉…]/u;
/** Punctuation a sentence puts after a URL, never kept at its end: ASCII ? ! . , : ; * _ ~ ' " (as reply links). */
const TRAILING = new Set([...`?!.,:;*_~'"`]);
/** http or https, then a host of at least one character, then anything but whitespace, "<" and ">". */
const URL_TOKEN = /^https?:\/\/[^/?#\s<>]+(?:[/?#][^\s<>]*)?$/i;
/** A letter or digit right before `http` means the URL is part of a longer word (`xhttps://…`), not a URL. */
const WORD = /[A-Za-z0-9]/;

/** The URL with the punctuation a sentence put after it taken off; a closing ")" goes only while unbalanced. */
function withoutTrailing(url: string): string {
  let end = url.length;
  for (;;) {
    const last = url[end - 1];
    if (last === undefined) break;
    if (TRAILING.has(last)) end--;
    else if (last === ')') {
      const head = url.slice(0, end);
      if (head.split('(').length >= head.split(')').length) break;
      end--;
    } else break;
  }
  return url.slice(0, end);
}

/**
 * The URL whose card the composer shows for `text` (the user's own words, without a reply's quote), or undefined.
 *
 * 1. The first `http://` or `https://` (any case) not right after an ASCII letter or digit starts a URL.
 * 2. The URL runs to the first whitespace, `<`, `>` or CJK punctuation mark (。，、；：！？（）「」『』【】〔〕《》〈〉…).
 * 3. Punctuation a sentence puts after it is taken off its end: ? ! . , : ; * _ ~ ' " and an unbalanced ")".
 * 4. What is left must have a host (at least one character after `//`); otherwise the next URL is tried.
 *
 * So `<https://a.com>`, `(https://a.com)` and `[label](https://a.com)` all give https://a.com, and the URL is
 * returned as written (its case and any trailing slash kept).
 */
export function composerLinkUrl(text: string): string | undefined {
  for (const match of text.matchAll(START)) {
    const at = match.index;
    if (at > 0 && WORD.test(text[at - 1]!)) continue;
    const rest = text.slice(at);
    const end = rest.search(END);
    const url = withoutTrailing(end < 0 ? rest : rest.slice(0, end));
    if (URL_TOKEN.test(url)) return url;
  }
  return undefined;
}

/**
 * The links a sent message keeps, as the host stores them: each an http(s) URL found in the message's text, each
 * once, in the order sent, at most MAX_SENT_LINKS. Anything else the client sent is dropped.
 */
export function sentLinks(text: string, links: readonly string[] | undefined): string[] {
  const kept: string[] = [];
  for (const link of links ?? []) {
    if (kept.length === MAX_SENT_LINKS) break;
    if (URL_TOKEN.test(link) && text.includes(link) && !kept.includes(link)) kept.push(link);
  }
  return kept;
}
