// `cn` with the app's type scale. Every `import { cn } from 'cn'` resolves here (alias in vite.config.ts and
// tsconfig.json), so shadcn's components get it too. Without the names below, `cn` reads `text-footnote` as a text
// colour and drops it next to `text-muted-foreground`.
import { createCn } from 'cn/config';

/** The levels defined as `--text-*` in index.css. Keep the two lists the same. */
export const typeScale = [
  'title-1',
  'title-2',
  'title-3',
  'body-status',
  'body',
  'subheadline',
  'footnote',
  'caption-1',
  'caption-2',
] as const;

export const cn = createCn({ extend: { classGroups: { 'font-size': [{ text: [...typeScale] }] } } });
