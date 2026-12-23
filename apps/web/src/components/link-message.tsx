import type { ChatItem, LinkPreview } from '@mose/protocol';
import { useContext, useEffect, useState } from 'react';
import { MessageActions } from '@/components/message-actions.tsx';
import { Message, MessageContent } from '@/components/ui/message';
import { hostOf } from '@/lib/chat/stream.ts';
import { AppContext } from '@/lib/connection/context.ts';
import { t } from '@/lib/i18n.ts';
import { cn } from '@/lib/utils';

/** The page's Open Graph preview from the host (kept by the session); undefined until it comes, or if it fails. */
export function usePreview(url: string): LinkPreview | undefined {
  const services = useContext(AppContext);
  const [preview, setPreview] = useState<LinkPreview>();
  useEffect(() => {
    if (!services) return;
    let live = true;
    services.session.previewLink(url).then(
      result => {
        if (live) setPreview(result);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [url, services]);
  return preview;
}

/**
 * A page as its own message: one the agent gave the user to open, in the reply's group on the agent's side in its
 * bubble's gray (`className`: the group's corners); or one the user wrote and kept the card for, after their bubble on
 * their side in its blue. Either way: 280px wide, the page's picture (1.91:1, Open Graph's own shape) inset at the top with corners of its own
 * when it has one, its title (two lines at most) and the page's domain under it, flush with the title. Until the
 * preview comes, or if it fails, the title is the host. The picture comes from the host as WebP (imagePath), on the
 * page's own origin. A tap opens the page in a new tab; hover or right-click for Reply, the time and Copy Link.
 * `appear`: fade in (a reply that just finished, not history).
 */
export function LinkMessage({
  url,
  message,
  appear = false,
  className,
  onReply,
}: {
  url: string;
  message: Extract<ChatItem, { kind: 'agent' | 'user' }>;
  appear?: boolean;
  className?: string | undefined;
  onReply(text: string): void;
}) {
  const preview = usePreview(url);
  const [picture, setPicture] = useState<'loading' | 'shown' | 'failed'>('loading');
  const host = hostOf(url);
  const title = preview?.title || host;
  const image = picture !== 'failed' ? preview?.imagePath : undefined;
  const side = message.kind === 'user' ? 'user' : 'agent';
  return (
    <Message
      align={side === 'user' ? 'end' : 'start'}
      className={cn(appear && 'fade-in animate-in duration-200 motion-reduce:animate-none')}
    >
      <MessageContent>
        <MessageActions side={side} text={url} at={message.at} onReply={onReply} copyLabel={t('Copy Link')}>
          {/* The bubble's background and corners, no border; 280px wide. */}
          <a
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`${title}, ${host}`}
            data-side={side}
            data-slot="link-message"
            className={cn(
              'block max-w-[280px] overflow-hidden rounded-[22px] no-underline transition-colors',
              side === 'user'
                ? 'bg-[#0074e8] text-white hover:bg-[color-mix(in_oklch,#0074e8,black_6%)]'
                : 'bg-secondary text-secondary-foreground hover:bg-[color-mix(in_oklch,var(--secondary),var(--foreground)_5%)]',
              image ? 'w-[280px] max-w-full' : 'w-fit',
              className,
            )}
          >
            {image && (
              // A flat muted area while the picture loads, fading to it; inset, with corners following the card's.
              <div className="m-1 mb-0 aspect-[1.91/1] overflow-hidden rounded-[18px] bg-muted">
                <img
                  src={image}
                  alt={preview?.imageAlt ?? ''}
                  decoding="async"
                  className={cn(
                    'size-full object-cover transition-opacity duration-200 motion-reduce:transition-none',
                    picture === 'shown' ? 'opacity-100' : 'opacity-0',
                  )}
                  onLoad={() => setPicture('shown')}
                  onError={() => setPicture('failed')}
                />
              </div>
            )}
            <div className="grid min-w-0 px-4 pt-2.5 pb-3">
              <span className="line-clamp-2 font-medium text-[15px] leading-5">{title}</span>
              {/* The domain as text alone, lined up with the title: the picture above already shows the page. */}
              <span
                className={cn(
                  'truncate text-[15px] leading-5',
                  side === 'user' ? 'text-white/70' : 'text-muted-foreground',
                )}
              >
                {host}
              </span>
            </div>
          </a>
        </MessageActions>
      </MessageContent>
    </Message>
  );
}
