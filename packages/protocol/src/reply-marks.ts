// Codex models on a ChatGPT plan may cite search results inline with private-use marks, e.g.
// U+E200 "cite" U+E202 "turn0search0" U+E201, which only ChatGPT's own app turns into links. Here they mean nothing:
// the pages a reply cites come with it as its `sources` (chat.ts), so the marks are taken out of what is shown, with
// the spaces before them ("26 <mark>." reads "26.").
const MARK = /[ \t]*[^]*/g;
/** A mark still arriving at the end of a streaming reply. */
const OPEN_MARK = /[ \t]*[^]*$/;

/** `text` without its private-use citation marks; while it streams (`final` false), without an unfinished one too. */
export function withoutCiteMarks(text: string, final = true): string {
  if (!text.includes('')) return text;
  const clean = text.replace(MARK, '');
  return final ? clean : clean.replace(OPEN_MARK, '');
}
