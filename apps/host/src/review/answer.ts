// What a host turn's answer says, read by the host's rules, not the model's:
// - Quiet: empty, or NO_REPLY alone. Case does not matter, and Markdown or punctuation around it does not either
//   ("NO_REPLY.", "`NO_REPLY`", "**no_reply**", an escaped "NO\_REPLY"): a model that dresses up its silence is still
//   silent. NO_REPLY with any other words is not quiet.
// - Plain text: what pages show where Markdown is not rendered (a notice, an Activity summary). Links become their
//   text, images their alt text; emphasis, inline code marks, headings, list and quote markers and code fences go.
//   Lines stay lines (blank runs become one line break). Clip after converting, so a clip never splits a link.

/** The answer that means "nothing worth saying". */
export const QUIET_REPLY = 'NO_REPLY';

/** Markdown and punctuation a model may wrap NO_REPLY in. */
const WRAP = String.raw`[\s*_~\x60"'“”‘’「」『』()[\]<>.,;:!?。，！？…-]*`;
const QUIET = new RegExp(`^${WRAP}no\\\\?_reply${WRAP}$`, 'iu');

/** Whether an answer says something: it is neither empty nor NO_REPLY alone (see the top of this file). */
export const saysSomething = (answer: string): boolean => {
  const text = answer.trim();
  return text !== '' && !QUIET.test(text);
};

/** The answer as plain text (see the top of this file). */
export function plainText(markdown: string): string {
  const lines = markdown
    .replace(/\r\n?/gu, '\n')
    .split('\n')
    // Code fences: the fence lines go, the code stays.
    .filter(line => !/^\s*(```|~~~)/u.test(line))
    .map(line =>
      line
        .replace(/^\s{0,3}#{1,6}\s+/u, '')
        .replace(/^\s*(?:>\s?)+/u, '')
        .replace(/^\s*(?:[-*+]|\d{1,3}[.)])\s+(?:\[[ xX]\]\s+)?/u, '')
        .replace(/!\[([^\]]*)\]\([^)]*\)/gu, '$1')
        .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
        .replace(/<(https?:[^>\s]+)>/gu, '$1')
        .replace(/`+/gu, '')
        .replace(/(\*\*|__|~~)(?=\S)(.+?)(?<=\S)\1/gu, '$2')
        .replace(/(^|[^\p{L}\p{N}*])\*(?=\S)(.+?)(?<=\S)\*(?![\p{L}\p{N}*])/gu, '$1$2')
        .replace(/(^|[^\p{L}\p{N}_])_(?=\S)(.+?)(?<=\S)_(?![\p{L}\p{N}_])/gu, '$1$2')
        .replace(/\\([\\`*_{}[\]()#+\-.!~>|])/gu, '$1')
        .trim(),
    );
  return lines
    .join('\n')
    .replace(/\n{2,}/gu, '\n')
    .trim();
}
