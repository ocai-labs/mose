// Links the agent gives the user to open (docs: the reply-style prompt, apps/host/src/chat/reply-style.ts): a bare
// URL alone on its own line is lifted out of the reply and shown as its own message after the reply's bubble, an
// Open Graph card. A page named inside a sentence stays in the sentence as a link. One pure function, so both clients
// split a reply the same way: fixtures/links/cases.json holds the cases both test against (the iOS app ports this
// function and reads the same file). No dependencies, no URL parsing: only the string rules below, so a port gives
// the same answers.

/** At most this many links leave a reply; link lines after the 4th distinct URL stay in its text. */
export const MAX_REPLY_LINKS = 4;

/** What a reply shows: its bubble's Markdown (empty: no bubble) and the links shown after it, in order. */
export interface ReplyLinks {
  text: string;
  links: string[];
}

/**
 * Pictures, audio and video by extension (of the path, before `?` and `#`): the Markdown renderer shows those as
 * media, so they are never lifted. Audio and video are apps/web's mediaKind() (lib/markdown/resource.ts).
 */
const MEDIA =
  /\.(?:png|jpe?g|gif|webp|avif|bmp|svg|ico|heic|heif|tiff?|mp3|wav|m4a|aac|ogg|oga|flac|opus|mp4|webm|mov|m4v|ogv)$/i;
/** A list item's marker and the space after it: `- `, `* `, `+ `, `1. `, `1) `. */
const MARKER = /^(?:[-*+]|\d{1,9}[.)])[ \t]+/;
/** A fence line opens or closes a fenced code block: three or more backticks or tildes. */
const FENCE = /^(`{3,}|~{3,})/;
/**
 * Punctuation a sentence puts after a URL, never kept at its end: ASCII ? ! . , : ; * _ ~ ' " and CJK
 * 。，、；：！？）」』】〕》〉…. A closing ")" goes only while the URL has more ")" than "(" (Wikipedia's balanced
 * parentheses stay).
 */
const TRAILING = new Set([...`?!.,:;*_~'"`, ...'。，、；：！？）」』】〕》〉…']);
/** http or https, then a host of at least one character, then anything but whitespace, "<" and ">". */
const URL_TOKEN = /^https?:\/\/[^/?#\s<>]+(?:[/?#][^\s<>]*)?$/i;
/** What an unfinished last line may still grow into a link line from: a marker, then the start of `<http(s)://…`. */
const PARTIAL =
  /^(?:(?:[-*+]|\d{1,9}[.)]?)|(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?<?(?:h|ht|htt|https?|https?:|https?:\/|https?:\/\/\S*)?)$/i;

/** The URL with the punctuation a sentence put after it taken off. */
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

const onlyTrailing = (rest: string) => [...rest].every(char => TRAILING.has(char) || char === ')');

/**
 * The URL a line gives the user to open, or undefined. The line, trimmed, is only `URL` or `<URL>`, optionally after
 * a list marker and before trailing punctuation; the URL is http(s) and not a picture, audio or video file. A line
 * starting with anything else (`>` quote, `|` table row, `#` heading, `[label](url)`, inline code, `www.…`, a path)
 * is not one.
 */
export function linkLineUrl(line: string): string | undefined {
  const content = line.trim().replace(MARKER, '');
  let url: string;
  if (content.startsWith('<')) {
    const close = content.indexOf('>');
    if (close < 0 || !onlyTrailing(content.slice(close + 1))) return undefined;
    url = content.slice(1, close);
  } else url = withoutTrailing(content);
  if (!URL_TOKEN.test(url)) return undefined;
  return MEDIA.test(url.split(/[?#]/, 1)[0]!) ? undefined : url;
}

const blank = (line: string) => line.trim() === '';

/**
 * Splits a reply into the text its bubble shows and the links shown after it as their own messages.
 *
 * 1. Line by line (LF or CRLF); lines inside fenced code blocks (``` or ~~~) are never touched.
 * 2. A link line (linkLineUrl) leaves the text, and its URL joins `links`: in order, each URL once (a repeated line
 *    leaves the text too), at most MAX_REPLY_LINKS; link lines with a 5th or later distinct URL stay in the text.
 * 3. While the reply streams (`final` false) its last line, the one with no newline after it yet, is not finished:
 *    it gives no link, and it is hidden from the text while it could still grow into a link line (`h`, `https:/`,
 *    `- https://a.co`…). Finished lines are lifted as soon as their newline arrives.
 * 4. When nothing was lifted or hidden the text is returned exactly as given. Otherwise the remaining lines are
 *    joined with LF, runs of blank lines outside code are collapsed to one, and blank lines at the start and the end
 *    are dropped.
 *
 * URLs inside sentences, `[label](url)` links, citations (`#citation-…`) and workspace paths are never lifted.
 */
export function splitReplyLinks(text: string, final: boolean): ReplyLinks {
  const lines = text.split(/\r?\n/);
  const links: string[] = [];
  const kept: { line: string; code: boolean }[] = [];
  let changed = false;
  let fence: string | undefined;
  for (const [index, line] of lines.entries()) {
    const open = !final && index === lines.length - 1;
    const marker = FENCE.exec(line.trim())?.[1];
    if (fence !== undefined) {
      kept.push({ line, code: true });
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker)
        fence = undefined;
      continue;
    }
    if (marker) {
      fence = marker;
      kept.push({ line, code: true });
      continue;
    }
    if (open) {
      if (!blank(line) && PARTIAL.test(line.trim())) changed = true;
      else kept.push({ line, code: false });
      continue;
    }
    const url = linkLineUrl(line);
    if (url !== undefined && (links.includes(url) || links.length < MAX_REPLY_LINKS)) {
      if (!links.includes(url)) links.push(url);
      changed = true;
      continue;
    }
    kept.push({ line, code: false });
  }
  if (!changed) return { text, links };
  const out: string[] = [];
  for (const { line, code } of kept) {
    if (!code && blank(line) && (out.length === 0 || blank(out.at(-1)!))) continue;
    out.push(line);
  }
  while (out.length && blank(out.at(-1)!)) out.pop();
  return { text: out.join('\n'), links };
}
