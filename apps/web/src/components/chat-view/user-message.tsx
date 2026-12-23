import type { ChatItem } from '@mose/protocol';
import { type MouseEvent, useLayoutEffect, useRef, useState } from 'react';
import { LinkMessage } from '@/components/link-message.tsx';
import { MessageActions } from '@/components/message-actions.tsx';
import { MessageMarkdown } from '@/components/message-markdown.tsx';
import { Bubble, BubbleContent } from '@/components/ui/bubble';
import { Message, MessageContent } from '@/components/ui/message';
import { useMessageScroller } from '@/components/ui/message-scroller';
import { fileKindOf } from '@/lib/chat/attachments.ts';
import type { ReplyQuote } from '@/lib/chat/reply-quote.ts';
import { useAppState } from '@/lib/connection/context.ts';
import { t } from '@/lib/i18n.ts';
import { cn } from '@/lib/utils';
import { SentFileCard } from './file-chip.tsx';

/** How long a message jumped to from a reply's quote glows (animate-reply-glow). */
export const REPLY_GLOW_MS = 600;

/** Only image data URLs are shown. */
const isImageSrc = (src: unknown): src is string =>
  typeof src === 'string' && /^data:image\/(png|jpeg|webp|gif);base64,/.test(src);

interface UserMessageProps {
  item: Extract<ChatItem, { kind: 'user' }>;
  /** The message replies to another: its quote shows over the bubble. */
  reply: ReplyQuote | undefined;
  /** The message quoted is the user's own. */
  own: boolean;
  /** The row the quote jumps to, when it is loaded. */
  jumpTo: string | undefined;
  glowing: boolean;
  onGlow(id: string): void;
  onReply(text: string): void;
}

/** Your message on the right: its images and files above the bubble, a reply's quote over it, and a card for each
 * link whose card you kept in the composer after it (item.links, user-links.ts). */
export function UserMessage({ item, reply, own, jumpTo, glowing, onGlow, onReply }: UserMessageProps) {
  const agentName = useAppState(state => state.agentName);
  const { scrollToMessage } = useMessageScroller();
  const images = item.images?.map(image => image.thumb).filter(isImageSrc) ?? [];
  const files = item.files ?? [];
  // What the bubble says: a reply's own words, without the quote over it.
  const words = reply ? reply.words : item.text;
  // To the message quoted, in the middle of the view; it glows once the scroll has come to rest.
  const jump = (event: MouseEvent<HTMLElement> | { currentTarget: HTMLElement }) => {
    if (!jumpTo || !scrollToMessage(jumpTo, { align: 'center', behavior: 'smooth' })) return;
    const viewport = event.currentTarget.closest<HTMLElement>('[data-slot="message-scroller-viewport"]');
    let started = false;
    const start = () => {
      if (started) return;
      started = true;
      viewport?.removeEventListener('scrollend', start);
      onGlow(jumpTo);
    };
    viewport?.addEventListener('scrollend', start);
    setTimeout(start, 500);
  };

  const message = (
    <Message align="end">
      <MessageContent>
        {(images.length > 0 || files.length > 0) && (
          // Images 220px wide, then one card per file, right-aligned and 4px apart, 4px above the bubble (the -mb
          // cancels part of the message's own 10px gap).
          <div className="-mb-1.5 flex max-w-[80%] flex-col items-end gap-1 self-end">
            {images.map((src, index) => (
              <img
                // biome-ignore lint/suspicious/noArrayIndexKey: images have no id; their order in the message is their identity
                key={index}
                src={src}
                alt={t('Image {number}', { number: index + 1 })}
                className="h-auto w-55 max-w-full rounded-[22px] object-cover"
              />
            ))}
            {files.map((file, index) => (
              <SentFileCard
                // biome-ignore lint/suspicious/noArrayIndexKey: the same upload can come twice; its place is its identity
                key={index}
                name={file.name}
                kind={fileKindOf(file.kind)}
                path={file.path}
                files={file.files}
              />
            ))}
          </div>
        )}
        {(reply || words) && (
          // A reply: whom it answered and the quote, then the words' bubble over the quote's foot.
          <div className="flex w-full min-w-0 flex-col items-end">
            {reply && (
              <QuoteBubble
                reply={reply}
                to={own ? undefined : agentName}
                under={Boolean(words)}
                onJump={jumpTo ? jump : undefined}
              />
            )}
            {words && (
              <div className={cn('relative flex w-full justify-end', reply && '-mt-3')}>
                <MessageActions side="user" text={words} at={item.at} onReply={onReply}>
                  {/* The user bubble: its own blue (#0074e8) in both modes, at most 520px, 16px text on a 22px line. */}
                  <Bubble align="end" className="max-w-[520px] *:data-[slot=bubble-content]:bg-[#0074e8]">
                    <BubbleContent
                      className={cn(
                        'whitespace-pre-wrap rounded-[22px] border-0 px-[15px] py-[11px] text-body leading-[22px]',
                        glowing && 'animate-reply-glow',
                      )}
                    >
                      {words}
                    </BubbleContent>
                  </Bubble>
                </MessageActions>
              </div>
            )}
          </div>
        )}
      </MessageContent>
    </Message>
  );
  if (!item.links?.length) return message;
  return (
    // The cards follow the bubble as messages of their own, the message's 10px apart.
    <div className="flex flex-col gap-2.5">
      {message}
      {item.links.map(url => (
        <LinkMessage key={url} url={url} message={item} onReply={onReply} />
      ))}
    </div>
  );
}

interface QuoteBubbleProps {
  reply: ReplyQuote;
  /** The agent's name, or undefined for the user's own message. */
  to: string | undefined;
  /** The user's words follow, over the quote's foot. */
  under: boolean;
  onJump: ((event: MouseEvent<HTMLElement> | { currentTarget: HTMLElement }) => void) | undefined;
}

/**
 * A reply's quote: "You replied to …" after the reply arrow, its end lined up with the bubble's words, over
 * the quote as Markdown, 13px and secondary, in the agent's gray. A long quote shows its first lines (87px), fading
 * out; the user's bubble covers its foot (12px). A click jumps to the message quoted.
 */
function QuoteBubble({ reply, to, under, onJump }: QuoteBubbleProps) {
  const box = useRef<HTMLDivElement>(null);
  const [cut, setCut] = useState(false);
  useLayoutEffect(() => {
    const element = box.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const measure = () => setCut(element.scrollHeight > element.clientHeight + 1);
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    if (element.firstElementChild) observer.observe(element.firstElementChild);
    measure();
    return () => observer.disconnect();
  }, []);
  return (
    <div className="flex min-w-0 max-w-[min(520px,80%)] flex-col items-end gap-1">
      <p className="flex items-center gap-1.5 pe-[15px] text-footnote text-muted-foreground">
        <svg viewBox="0 0 24 24" aria-hidden="true" className="size-3.5 shrink-0 fill-current">
          <path d="M10 4 2 11l8 7v-4.5c5 0 8.5 1.5 11 6-.5-6.5-4.5-10.7-11-11z" />
        </svg>
        {to ? t('You replied to {name}', { name: to }) : t('You replied to yourself')}
      </p>
      <div
        ref={box}
        className={cn(
          'max-w-full overflow-hidden rounded-[22px] bg-secondary',
          under ? 'max-h-[99px]' : 'max-h-[87px]',
          onJump && 'cursor-pointer',
        )}
        {...(onJump && {
          role: 'button',
          tabIndex: 0,
          onClick: onJump,
          onKeyDown: event => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            event.preventDefault();
            onJump(event);
          },
        })}
      >
        <div
          className={cn(
            'px-[15px] pt-[11px]',
            under ? 'pb-[23px]' : 'pb-[11px]',
            cut && '[mask-image:linear-gradient(to_bottom,black_61px,transparent_84px)]',
          )}
        >
          <MessageMarkdown text={reply.quote} className="text-[13px] text-muted-foreground leading-[18px]" />
        </div>
      </div>
    </div>
  );
}
