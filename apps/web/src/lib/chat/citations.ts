// The pages a reply cites (its `sources`, packages/protocol chat.ts) as small pills in its text:
// at each place the model's service says the reply cites one (`cites`), a Markdown link to
// `#citation-<index>` that MarkdownLink shows as the page's pill. A reply whose sources came without places (a search
// the service did not tie to words) gets them after its text, in their own paragraph.
import type { ChatCite, ChatSource } from '@mose/protocol';

const LINK = /\[\d+\]\(#citation-(\d+)\)/g;

const link = (source: number) => `[${source + 1}](#citation-${source})`;

/**
 * `text` with a citation link at each cite (`at`: a UTF-16 offset into `text`; one past the end, or a source it does
 * not have, is skipped). Cites at the same place keep their order. `final`: the reply is done, so uncited sources may
 * follow it.
 */
export function withCitations(
  text: string,
  sources: readonly ChatSource[] | undefined,
  cites: readonly ChatCite[] | undefined,
  final = true,
): string {
  if (!sources?.length) return text;
  const placed = (cites ?? []).filter(
    cite => Number.isInteger(cite.at) && cite.at >= 0 && cite.at <= text.length && sources[cite.source] !== undefined,
  );
  if (!placed.length) {
    if (!final || cites?.length) return text;
    return `${text}\n\n${sources.map((_, index) => link(index)).join(' ')}`;
  }
  let out = '';
  let from = 0;
  for (const cite of [...placed].sort((a, b) => a.at - b.at)) {
    out += text.slice(from, cite.at) + link(cite.source);
    from = cite.at;
  }
  return out + text.slice(from);
}

/** `text` without the citation links withCitations put in (what Copy copies). */
export function withoutCitations(text: string): string {
  const out = text.replace(LINK, '');
  return out === text ? text : out.trimEnd();
}

/** The source index a `#citation-<index>` link names, or undefined for any other link. */
export function citationIndex(href: string): number | undefined {
  const match = /^#citation-(\d+)$/.exec(href);
  return match ? Number(match[1]) : undefined;
}
