import type { ChatItem } from '@mose/protocol';
import { splitReplyBreaks } from '@mose/protocol/reply-breaks';
import { splitReplyLinks } from '@mose/protocol/reply-links';
import { withoutCiteMarks } from '@mose/protocol/reply-marks';
import { useEffect, useState } from 'react';
import { LinkMessage } from '@/components/link-message.tsx';
import { MarkdownSources } from '@/components/markdown-links.tsx';
import { MessageActions } from '@/components/message-actions.tsx';
import { MessageMarkdown } from '@/components/message-markdown.tsx';
import { Bubble, BubbleContent } from '@/components/ui/bubble';
import { Message, MessageContent } from '@/components/ui/message';
import { useSmoothText } from '@/hooks/use-smooth-text.ts';
import { withCitations, withoutCitations } from '@/lib/chat/citations.ts';
import { type ReplyPart, splitReplyMedia } from '@/lib/chat/reply-media.ts';
import { useAppState } from '@/lib/connection/context.ts';
import { t } from '@/lib/i18n.ts';
import { cn } from '@/lib/utils';
import { groupCorners, ReplyAudio, ReplyFile, ReplyImages, ReplyVideo } from './reply-media.tsx';

export type AgentItem = Extract<ChatItem, { kind: 'agent' }>;

interface AgentMessageProps {
  item: AgentItem;
  streaming: boolean;
  /** Just jumped to from a reply's quote: the bubble glows a moment. */
  glowing?: boolean;
  onReply(text: string): void;
}

/**
 * What a reply shows of the text revealed so far: its bubbles, the text without the links it gives (splitReplyLinks)
 * cut at the model's message breaks (splitReplyBreaks), both final once it stops revealing; whether it is still the
 * typing dots (while it reveals and has no bubble yet: a reply that so far is only a link, or an unfinished break,
 * keeps the dots); and the links that follow it as their own cards once it is done. The pages it cites are pills in
 * its text (withCitations), placed before the service's cite marks are taken out, since the places count them.
 */
export function replyParts(
  revealed: string,
  revealing: boolean,
  cited: Pick<AgentItem, 'sources' | 'cites'> = {},
): { bubbles: string[]; dots: boolean; links: string[] } {
  const marked = withCitations(revealed, cited.sources, cited.cites, !revealing);
  const { text, links } = splitReplyLinks(withoutCiteMarks(marked, !revealing), !revealing);
  const bubbles = splitReplyBreaks(text, !revealing);
  return { bubbles, dots: revealing && bubbles.length === 0, links: revealing ? [] : links };
}

const NO_SOURCES: NonNullable<AgentItem['sources']> = [];

/** How long the typing dots take to fade where they are when a reply turns out to be only links. */
const DOTS_FADE_MS = 200;

/** One message of a reply's group: its words, a picture, recording, video or file (reply-media.ts), or a link. */
type GroupPart = ReplyPart | { kind: 'link'; url: string };

/**
 * The agent's reply, revealed at an even pace as it arrives (incomplete Markdown included): a group of
 * messages 4px apart, the corners where two touch 6px (groupCorners). A bubble per message the model broke it into
 * (packages/protocol reply-breaks.ts; none: one bubble); inside each, a line of pictures, a recording, a video or a
 * workspace file is a message of its own, in place (reply-media.ts); the links it gives (splitReplyLinks) follow as
 * link cards once it is done. Each finished bubble gets its own copy and reply actions. Until its first words show, a
 * streaming reply is the typing dots, in the same bubble, which then widens with the words; a reply that is only links
 * keeps the dots through its stream, and they fade where they are before its cards fade in. While it reveals, the
 * bubble is at least as wide as the dots, so it never narrows first. The pages it cites are pills in its text.
 */
export function AgentMessage({ item, streaming, glowing = false, onReply }: AgentMessageProps) {
  const text = useSmoothText(item.text, streaming);
  const revealing = streaming || text.length < item.text.length;
  const { bubbles, dots: typing, links } = replyParts(text, revealing, item);
  // A reply that arrived here (not loaded already done): its cards fade in.
  const [arrived] = useState(() => item.done !== true);
  // Whether this reply showed the dots, and whether they are fading now that it turned out to be only links.
  const [dotted, setDotted] = useState(false);
  if (typing && !dotted) setDotted(true);
  const finished = item.done === true && !revealing;
  const fading = finished && bubbles.length === 0 && dotted;
  const [faded, setFaded] = useState(false);
  useEffect(() => {
    if (!fading) return;
    const timer = setTimeout(() => setFaded(true), DOTS_FADE_MS);
    return () => clearTimeout(timer);
  }, [fading]);

  if (fading && !faded)
    return (
      <Message aria-hidden>
        <MessageContent className="max-w-[85%]">
          <Bubble variant="secondary" className="max-w-full">
            <BubbleContent className="fade-out min-w-16 animate-out rounded-[22px] border-0 fill-mode-forwards px-[15px] py-[11px] duration-200 motion-reduce:animate-none">
              <TypingDots />
            </BubbleContent>
          </Bubble>
        </MessageContent>
      </Message>
    );
  const last = bubbles.length - 1;
  const parts: GroupPart[] = typing
    ? [{ kind: 'text', text: '' }]
    : bubbles.flatMap((bubble, index) => splitReplyMedia(bubble, !(revealing && index === last)));
  if (finished) parts.push(...links.map(url => ({ kind: 'link' as const, url })));
  if (!parts.length) return null;
  return (
    <MarkdownSources value={item.sources ?? NO_SOURCES}>
      <ReplyGroup
        item={item}
        parts={parts}
        typing={typing}
        revealing={revealing}
        glowing={glowing}
        appear={arrived}
        onReply={onReply}
      />
    </MarkdownSources>
  );
}

/**
 * The reply's messages, 4px apart. A bubble of words is a message of its own: the last one grows while the reply
 * arrives, and each finished one has its own actions (Reply quotes that message, Copy copies it); the dots are one
 * bubble of their own. Pictures, recordings, videos, files and links are reply-media.tsx's and link-message.tsx's.
 */
function ReplyGroup({
  item,
  parts,
  typing,
  revealing,
  glowing,
  appear,
  onReply,
}: {
  item: AgentItem;
  parts: GroupPart[];
  typing: boolean;
  revealing: boolean;
  glowing: boolean;
  appear: boolean;
  onReply(text: string): void;
}) {
  const count = parts.length;
  const lastText = parts.findLastIndex(part => part.kind === 'text');
  const bubble = (text: string, index: number) => (
    <Bubble variant="secondary" className="max-w-full" data-phase={item.phase} aria-busy={revealing || undefined}>
      <BubbleContent
        className={cn(
          'border-0 px-[15px] py-[11px]',
          groupCorners(index, count),
          revealing && 'min-w-16',
          glowing && 'animate-reply-glow',
          typing && 'fade-in animate-in duration-200 motion-reduce:animate-none',
        )}
      >
        {typing ? <TypingDots /> : <MessageMarkdown text={text} streaming={revealing && index === lastText} />}
      </BubbleContent>
    </Bubble>
  );
  const messages = parts.map((part, index) => {
    const placed = { index, count, appear };
    switch (part.kind) {
      case 'images':
        // biome-ignore lint/suspicious/noArrayIndexKey: a reply's parts only grow at the end, so a position stays its part
        return <ReplyImages key={index} images={part.images} {...placed} />;
      case 'audio':
        // biome-ignore lint/suspicious/noArrayIndexKey: as above
        return <ReplyAudio key={index} media={part.media} {...placed} />;
      case 'video':
        // biome-ignore lint/suspicious/noArrayIndexKey: as above
        return <ReplyVideo key={index} media={part.media} {...placed} />;
      case 'file':
        // biome-ignore lint/suspicious/noArrayIndexKey: as above
        return <ReplyFile key={index} path={part.path} label={part.label} {...placed} />;
      case 'link':
        return (
          <LinkMessage
            key={part.url}
            url={part.url}
            message={item}
            appear={appear}
            className={groupCorners(index, count)}
            onReply={onReply}
          />
        );
      default:
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: as above
          <Message key={index}>
            {revealing ? (
              <MessageContent className="max-w-[85%]">{bubble(part.text, index)}</MessageContent>
            ) : (
              <MessageContent>
                <MessageActions side="agent" text={withoutCitations(part.text)} at={item.at} onReply={onReply}>
                  {bubble(part.text, index)}
                </MessageActions>
              </MessageContent>
            )}
          </Message>
        );
    }
  });
  return messages.length === 1 ? messages[0] : <div className="flex flex-col gap-1">{messages}</div>;
}

/**
 * Three 8px dots in the secondary text color, one line of a reply tall (22px), lifting and brightening in turn; with
 * reduced motion they only pulse. One element for assistive technology, "<name> is working", that announces nothing
 * as it moves.
 */
export function TypingDots() {
  const agentName = useAppState(state => state.agentName);
  return (
    <div
      role="img"
      aria-label={t('{name} is working', { name: agentName })}
      data-slot="typing-dots"
      className="flex h-[22px] items-center gap-[5px]"
    >
      {[0, 200, 400].map(delay => (
        <span
          key={delay}
          className="size-2 animate-typing-dot rounded-full bg-muted-foreground opacity-40 motion-reduce:animate-typing-pulse"
          style={{ animationDelay: `${delay}ms` }}
        />
      ))}
    </div>
  );
}
