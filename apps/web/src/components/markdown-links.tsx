import { type ChatSource, topicOfHref } from '@mose/protocol';
import { createContext, type MouseEvent, type ReactNode, useContext } from 'react';
import { citationIndex } from '@/lib/chat/citations.ts';
import { hostOf } from '@/lib/chat/stream.ts';
import { AppContext } from '@/lib/connection/context.ts';
import type { Session } from '@/lib/connection/session.ts';
import { cn } from '@/lib/utils';
import { WorkspaceLink, workspacePath } from './workspace-file.tsx';

const blocked = 'markdown-blocked-link text-muted-foreground';

/**
 * The workspace file the Markdown being shown was read from (a document, a Markdown file in the file preview), so
 * its relative links resolve next to it; a reply has none, and its links resolve against the workspace root.
 */
export const MarkdownBasePath = createContext<string | undefined>(undefined);

/** The pages the reply being shown cites (its `sources`), which its `#citation-<index>` links name. */
export const MarkdownSources = createContext<readonly ChatSource[]>([]);

const pill =
  'markdown-citation mx-0.5 inline-flex h-4.5 max-w-40 items-center rounded-full bg-muted px-1.5 align-[1px] text-xs leading-4.5 text-muted-foreground no-underline';

/** A cited page as a small pill with its site's name, the page's title on hover; one it does not know, its label. */
export function CitationPill({ source, label }: { source?: ChatSource | undefined; label: string }) {
  const name = source?.title || (source?.url ? hostOf(source.url) : label);
  const content = <span className="truncate">{source?.url ? hostOf(source.url) : label}</span>;
  return source?.url ? (
    <a
      className={cn(pill, 'hover:text-foreground')}
      data-plain
      href={source.url}
      target="_blank"
      rel="noopener noreferrer"
      title={name}
    >
      {content}
    </a>
  ) : (
    <span className={pill} title={name}>
      {content}
    </span>
  );
}

export function textOf(children: ReactNode): string {
  if (typeof children === 'string' || typeof children === 'number') return String(children);
  if (Array.isArray(children)) return children.map(textOf).join('');
  return '';
}

/**
 * A link to a topic (topicHref, a review's pointer): opens it in the page, or says it is gone. Without a session (a
 * render outside the app) it is a plain anchor.
 */
export function TopicLink({
  topic,
  href,
  session,
  children,
}: {
  topic: string;
  href: string;
  session: Session | undefined;
  children?: ReactNode;
}) {
  // The page has no routes: the hash would only change the address, and a new tab or window (Ctrl-, Shift- or
  // middle-click) would open the main chat, so every click, of any button or with any key held, opens it here.
  const open = (event: MouseEvent) => {
    event.preventDefault();
    session?.openLinked(topic);
  };
  return (
    <a
      href={href}
      onClick={open}
      onAuxClick={event => {
        if (event.button === 1) open(event);
      }}
    >
      {children}
    </a>
  );
}

/**
 * Replacement for Markdown `<a>`: a citation is the cited page's pill, web links open in a new tab, a topic link opens the topic, mail and in-page links
 * as they are, a file inside /work opens in its preview; anything else (javascript:, a path outside the workspace) is
 * shown as text. A URL written out inside a sentence shows
 * only the site's name (youtube.com) and the whole URL on hover; one alone on its line stays the whole URL, a plain link.
 */
export function MarkdownLink({
  href = '',
  alone = false,
  children,
}: {
  href?: string | undefined;
  /** The only thing in its paragraph. */
  alone?: boolean;
  children?: ReactNode;
}) {
  const session = useContext(AppContext)?.session;
  const basePath = useContext(MarkdownBasePath);
  const sources = useContext(MarkdownSources);
  const target = href.trim();
  const cited = citationIndex(target);
  if (cited !== undefined)
    return <CitationPill source={sources[cited]} label={textOf(children) || String(cited + 1)} />;
  const topic = topicOfHref(target);
  if (topic !== undefined)
    return (
      <TopicLink topic={topic} href={target} session={session}>
        {children}
      </TopicLink>
    );
  if (/^https?:\/\//i.test(target)) {
    const bare = textOf(children).trim() === href;
    return (
      <a
        className={bare && !alone ? 'markdown-bare-link' : undefined}
        href={target}
        target="_blank"
        rel="noopener noreferrer"
        title={bare ? target : undefined}
      >
        {bare && !alone ? hostOf(target) : children}
      </a>
    );
  }
  if (/^(?:mailto:|#)/i.test(target)) return <a href={target}>{children}</a>;
  const path = workspacePath(target, basePath);
  if (path) return <WorkspaceLink path={path}>{children}</WorkspaceLink>;
  return <span className={blocked}>{children}</span>;
}
