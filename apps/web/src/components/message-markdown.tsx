import { type ComponentProps, createContext, useContext, useMemo } from 'react';
import {
  type Components,
  defaultRehypePlugins,
  defaultRemarkPlugins,
  type PluginConfig,
  Streamdown,
  type StreamdownProps,
} from 'streamdown';

type Pluggable = NonNullable<StreamdownProps['rehypePlugins']>[number];

import { cjk } from '@streamdown/cjk';
import { code } from '@streamdown/code';
import { createMathPlugin } from '@streamdown/math';
import 'katex/dist/katex.min.css';
import 'streamdown/styles.css';
import { rehypeHighlight } from '@/lib/markdown/highlight.ts';
import { remarkSoftBreaks } from '@/lib/markdown/soft-breaks.ts';
import { cn } from '@/lib/utils';
import { MarkdownBasePath, MarkdownLink } from './markdown-links.tsx';
import { MarkdownImage } from './markdown-media.tsx';
import { MermaidDiagram } from './mermaid-diagram.tsx';

export interface MarkdownContentProps {
  text: string;
  streaming?: boolean | undefined;
  className?: string | undefined;
  /** Marks this text wherever it appears (a document's Find). */
  searchQuery?: string | undefined;
  /** The workspace file this Markdown was read from; its relative links resolve next to it. */
  basePath?: string | undefined;
}

/**
 * Typography for rendered Markdown, set on the renderer's container: body 16/22, 8px between blocks; headings 30/34, 24/31.2, 18/26, 16/26, 16/24, 14/20 with 8px above and
 * below (the first one too); links without underline; inline code 15px, plain, dimmed; quotes italic with quote marks,
 * a 4px rule and 16px around; lists 20px (bullets) or 24px (numbers) in, items 4px apart, task items in line with
 * them; a code block one 12px panel, its 32px header (language, Copy, Download) and the code 14/21 without line
 * numbers; a table without frame or buttons, 16/22, a line under each row; formulas at the text's size, a display
 * formula centered with 20px around. Links styled here skip anchors that carry their own look (`data-plain`).
 */
const prose = [
  'flex min-w-0 flex-col gap-2 font-sans text-base leading-[22px] wrap-anywhere *:my-0',
  '[&_:is(h1,h2,h3,h4,h5,h6)]:my-2 [&>:is(h1,h2,h3,h4,h5,h6):first-child]:mt-2 [&_:is(h1,h2,h3,h4,h5,h6)]:font-semibold',
  '[&_h1]:text-[30px] [&_h1]:leading-[34px] [&_h2]:text-2xl [&_h2]:leading-[1.3] [&_h3]:text-lg [&_h3]:leading-[26px]',
  '[&_h4]:text-base [&_h4]:leading-[26px] [&_h5]:text-base [&_h5]:leading-6 [&_h6]:text-sm [&_h6]:leading-5',
  '[&_:is(ul,ol)]:mb-1 [&_:is(ul,ol)]:list-outside [&_ul]:ps-5 [&_ol]:ps-6 [&_li_ul]:ps-5 [&_li_ol]:ps-6 [&_ul]:list-disc [&_ol]:list-decimal [&_li]:ps-1 [&_ul>li::marker]:text-[10px]',
  '[&_li:has(>input[type=checkbox])]:list-none [&_li>input[type=checkbox]]:me-1 [&_li>input[type=checkbox]]:accent-primary',
  '[&_blockquote]:my-4 [&_blockquote]:border-s-4 [&_blockquote]:border-border [&_blockquote]:ps-4 [&_blockquote]:text-foreground [&_blockquote]:italic',
  '[&_blockquote>p:first-child]:before:content-[open-quote] [&_blockquote>p:last-child]:after:content-[close-quote] [&_hr]:mb-0.5 [&_hr]:border-0 [&_hr]:border-t',
  '[&_a:not([data-plain])]:text-primary [&_a:not([data-plain])]:no-underline',
  '[&_:not(pre)>code]:rounded-none [&_:not(pre)>code]:bg-transparent [&_:not(pre)>code]:px-0.5 [&_:not(pre)>code]:py-0 [&_:not(pre)>code]:text-[15px] [&_:not(pre)>code]:leading-[22px] [&_:not(pre)>code]:text-foreground/80',
  '[&_[data-streamdown=code-block]]:m-0 [&_[data-streamdown=code-block]]:gap-0 [&_[data-streamdown=code-block]]:rounded-[12px] [&_[data-streamdown=code-block]]:border-0 [&_[data-streamdown=code-block]]:bg-muted [&_[data-streamdown=code-block]]:p-0',
  '[&_[data-streamdown=code-block-header]]:h-8 [&_[data-streamdown=code-block-header]]:ps-4 [&_[data-streamdown=code-block-header]]:pe-2 [&_[data-streamdown=code-block-header]]:text-muted-foreground/70',
  '[&_:has(>[data-streamdown=code-block-actions])]:top-0.5 [&_:has(>[data-streamdown=code-block-actions])]:right-2',
  '[&_[data-streamdown=code-block-actions]]:flex-row-reverse [&_[data-streamdown=code-block-actions]]:gap-0 [&_[data-streamdown=code-block-actions]]:border-0 [&_[data-streamdown=code-block-actions]]:bg-transparent [&_[data-streamdown=code-block-actions]]:p-0 [&_[data-streamdown=code-block-actions]]:backdrop-blur-none',
  '[&_[data-streamdown=code-block-actions]_button]:grid [&_[data-streamdown=code-block-actions]_button]:size-7 [&_[data-streamdown=code-block-actions]_button]:place-items-center [&_[data-streamdown=code-block-actions]_button]:text-muted-foreground/70',
  '[&_[data-streamdown=code-block-body]]:rounded-none [&_[data-streamdown=code-block-body]]:border-0 [&_[data-streamdown=code-block-body]]:bg-transparent [&_[data-streamdown=code-block-body]]:px-5 [&_[data-streamdown=code-block-body]]:pt-0 [&_[data-streamdown=code-block-body]]:pb-4',
  '[&_pre]:text-sm [&_pre]:leading-[21px]',
  '[&_[data-streamdown=table-wrapper]]:my-0 [&_[data-streamdown=table-wrapper]]:gap-0 [&_[data-streamdown=table-wrapper]]:rounded-none [&_[data-streamdown=table-wrapper]]:border-0 [&_[data-streamdown=table-wrapper]]:bg-transparent [&_[data-streamdown=table-wrapper]]:p-0',
  '[&_[data-streamdown=table-wrapper]>div]:rounded-none [&_[data-streamdown=table-wrapper]>div]:border-0 [&_[data-streamdown=table-wrapper]>div]:bg-transparent',
  '[&_table]:border-collapse [&_table]:border-0 [&_table]:text-base [&_table]:leading-[22px] [&_thead]:bg-transparent [&_tbody>tr]:border-0',
  '[&_:is(th,td)]:border-b [&_:is(th,td)]:border-border [&_:is(th,td)]:py-2 [&_:is(th,td)]:ps-0 [&_:is(th,td)]:pe-4 [&_:is(th,td)]:text-start [&_:is(th,td)]:text-base [&_:is(th,td)]:leading-[22px] [&_th]:font-semibold',
  // KaTeX's stylesheet is outside the cascade layers, so it wins over these unless they are important.
  '[&_.katex]:text-[1em]! [&_.katex-display]:my-5! [&_.katex-display]:py-2 [&_.katex-display]:overflow-x-auto [&_.katex-display]:overflow-y-hidden',
  '[&_mark]:rounded-xs [&_mark]:bg-highlight [&_mark]:text-inherit',
  '[&_section[data-footnotes]]:text-sm [&_section[data-footnotes]]:leading-5 [&_section[data-footnotes]]:text-muted-foreground',
].join(' ');

/** Tables carry no buttons; code blocks only Copy and Download (Streamdown's, reordered in `prose`). */
const controls = { table: false, code: true } as const;

const plugins: PluginConfig = {
  cjk,
  code,
  // Models write inline math as `$x$` far more often than `$$x$$`, so single dollars are enabled (the plugin's
  // default is off).
  math: createMathPlugin({ singleDollarTextMath: true }),
  // Diagrams render in our sandboxed frame instead of @streamdown/mermaid, because the host CSP blocks the inline
  // styles Mermaid writes into the page.
  renderers: [{ language: 'mermaid', component: MermaidDiagram }],
};

/**
 * KaTeX via remark-math only understands dollar delimiters; rewrite the LaTeX `\(…\)` and `\[…\]` forms outside code
 * spans and fences. A dollar before a digit is a price, not math: with single-dollar math on, "**$34.99** … **$44.99**"
 * turned into one formula and left the bold marks as text. A formula alone on its line, `$$…$$` (or `\[…\]`), is a
 * display formula, centered on its own: remark-math takes it as one only with the `$$` on lines of their own.
 */
export function normalizeMathDelimiters(text: string): string {
  return text
    .split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/)
    .map((part, index) =>
      index % 2
        ? part
        : part
            .replace(/(?<![\\$])\$(?=\d)/g, () => '\\$')
            .replace(/\\\[([\s\S]+?)\\\]/g, (_, body: string) => `$$${body}$$`)
            .replace(/\\\(([\s\S]+?)\\\)/g, (_, body: string) => `$${body}$`),
    )
    .join('')
    .split(/(```[\s\S]*?(?:```|$))/)
    .map((part, index) =>
      index % 2
        ? part
        : part.replace(
            /^([ \t]*)\$\$(?!\$)((?:(?!\$\$)[^\n])*[^\s$])\$\$[ \t]*$/gm,
            (_, indent: string, body: string) => `${indent}$$\n${indent}${body.trim()}\n${indent}$$`,
          ),
    )
    .join('');
}

interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  children?: HastNode[];
}

const [sanitize, schema] = defaultRehypePlugins.sanitize as [unknown, unknown];

/**
 * Streamdown's defaults are raw HTML -> rehype-sanitize -> rehype-harden. We keep raw + sanitize and drop harden:
 * MarkdownLink and MarkdownImage already allow only web, mail and anchor targets and files in the workspace.
 */
const rehypePlugins: Pluggable[] = [defaultRehypePlugins.raw!, [sanitize, schema] as Pluggable];

/** Streamdown's own (GFM and the rest), then single line breaks kept (soft-breaks.ts). */
const remarkPlugins: Pluggable[] = [...Object.values(defaultRemarkPlugins), remarkSoftBreaks as Pluggable];

/** Set by the paragraph whose only content is one link: a bare URL on its own line stays a whole, plain link. */
const AloneInParagraph = createContext(false);

type ParagraphProps = ComponentProps<'p'> & { node?: HastNode };

/** A paragraph holding only images becomes a grid; one holding only a link says so to the link. */
function Paragraph({ node, children, ...props }: ParagraphProps) {
  const items = node?.children?.filter(child => !(child.type === 'text' && !child.value?.trim())) ?? [];
  if (items.length === 1 && items[0]!.tagName === 'a')
    return (
      <AloneInParagraph.Provider value={true}>
        <p {...props}>{children}</p>
      </AloneInParagraph.Provider>
    );
  const images = items.length > 1 && items.every(child => child.tagName === 'img');
  if (images)
    return (
      <div
        className="markdown-image-grid grid max-w-130 grid-cols-2 gap-1 data-[count=3]:grid-cols-3 [&_button]:aspect-square [&_button]:w-full [&_button]:rounded-lg [&_img]:size-full [&_img]:max-h-none [&_img]:object-cover"
        data-count={Math.min(items.length, 4)}
      >
        {children}
      </div>
    );
  return <p {...props}>{children}</p>;
}

function Link({ href, children }: ComponentProps<'a'>) {
  const alone = useContext(AloneInParagraph);
  return (
    <MarkdownLink href={href} alone={alone}>
      {children}
    </MarkdownLink>
  );
}

const components: Components = {
  a: Link as NonNullable<Components['a']>,
  img: ({ src, alt }) => <MarkdownImage src={typeof src === 'string' ? src : undefined} alt={alt} />,
  p: Paragraph as NonNullable<Components['p']>,
};

/** A reply's Markdown; while it streams, unfinished Markdown is shown as it will end up. */
export function MessageMarkdown({ text, streaming = false, className, searchQuery, basePath }: MarkdownContentProps) {
  const source = useMemo(() => normalizeMathDelimiters(text), [text]);
  const rehype = useMemo(
    () => (searchQuery?.trim() ? [...rehypePlugins, rehypeHighlight(searchQuery) as Pluggable] : rehypePlugins),
    [searchQuery],
  );
  return (
    <MarkdownBasePath value={basePath}>
      <Streamdown
        className={cn(prose, 'markdown-message', className)}
        mode={streaming ? 'streaming' : 'static'}
        controls={controls}
        lineNumbers={false}
        isAnimating={streaming}
        animated={streaming}
        plugins={plugins}
        components={components}
        remarkPlugins={remarkPlugins}
        rehypePlugins={rehype}
      >
        {source}
      </Streamdown>
    </MarkdownBasePath>
  );
}

/** The same rendering for text that is not a message (a step's detail). */
export const MarkdownContent = MessageMarkdown;
