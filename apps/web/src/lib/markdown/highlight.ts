// Find in a document (DocViewer): the matches of the query marked in the rendered Markdown.

interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

/**
 * A text node's value with every match of `needle` wrapped in `<mark>`; undefined when none matches. Matching runs on
 * the value itself (case-insensitively), so each mark covers exactly the characters found: lower-casing a copy first
 * would shift the positions after a letter whose lower case is longer ("İ" becomes two characters).
 */
function marked(value: string, needle: RegExp): HastNode[] | undefined {
  const out: HastNode[] = [];
  let at = 0;
  for (const match of value.matchAll(needle)) {
    const hit = match.index;
    if (hit > at) out.push({ type: 'text', value: value.slice(at, hit) });
    out.push({
      type: 'element',
      tagName: 'mark',
      properties: { className: ['markdown-search-hit'] },
      children: [{ type: 'text', value: match[0] }],
    });
    at = hit + match[0].length;
  }
  if (!out.length) return undefined;
  if (at < value.length) out.push({ type: 'text', value: value.slice(at) });
  return out;
}

/** A rehype plugin that wraps occurrences of `query` in `<mark>`, skipping code and math. */
export function rehypeHighlight(query: string) {
  const text = query.trim();
  const needle = new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
  const visit = (node: HastNode) => {
    if (!node.children || ['code', 'pre', 'mark', 'script', 'style'].includes(node.tagName ?? '')) return;
    if (String(node.properties?.className ?? '').includes('katex')) return;
    node.children = node.children.flatMap(child => {
      if (child.type === 'text' && child.value) return marked(child.value, needle) ?? [child];
      visit(child);
      return [child];
    });
  };
  return () => (tree: HastNode) => {
    if (text) visit(tree);
  };
}
