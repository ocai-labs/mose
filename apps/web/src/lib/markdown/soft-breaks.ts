// Single line breaks stay line breaks, as in every chat app: the rule of remark-breaks, without the package.

interface MdastNode {
  type: string;
  value?: string;
  children?: MdastNode[];
}

const LINE_BREAK = /\r?\n[ \t]*/;

/** A remark plugin: a newline inside a text run becomes a `break` node (`<br>`); code and math keep theirs. */
export function remarkSoftBreaks() {
  const visit = (node: MdastNode) => {
    if (!node.children) return;
    node.children = node.children.flatMap(child => {
      if (child.type !== 'text' || !child.value?.includes('\n')) {
        visit(child);
        return [child];
      }
      return child.value
        .split(LINE_BREAK)
        .flatMap((part, index): MdastNode[] => [
          ...(index > 0 ? [{ type: 'break' }] : []),
          ...(part ? [{ type: 'text', value: part }] : []),
        ]);
    });
  };
  return (tree: MdastNode) => visit(tree);
}
