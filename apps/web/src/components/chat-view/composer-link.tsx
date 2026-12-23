// The link card inside the composer: the first http(s) URL the user writes (@mose/protocol's
// composerLinkUrl) gets its page's card above the field once the draft has held it a moment, not at every keystroke
// while it is typed. × hides the card for that URL; the URL stays in the text. The send names the URL whose card is
// kept (chat.send's links), and the sent message shows that card after its bubble (UserMessage).
import { composerLinkUrl } from '@mose/protocol/user-links';
import { X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { usePreview } from '@/components/link-message.tsx';
import { hostOf } from '@/lib/chat/stream.ts';
import { t } from '@/lib/i18n.ts';
import { cn } from '@/lib/utils';

/** How long the draft holds a URL before its card shows. */
export const LINK_SETTLE_MS = 300;

/**
 * The URL whose card the composer shows for `draft` (none when `off`: a new topic's first message carries no links),
 * hiding it for that URL; and the links a send of `draft` keeps: the card's URL while the draft still has it first.
 */
export function useComposerLink(draft: string, off: boolean) {
  const typedLink = off ? undefined : composerLinkUrl(draft);
  const [settledLink, setSettledLink] = useState<string>();
  useEffect(() => {
    if (!typedLink) {
      setSettledLink(undefined);
      return;
    }
    const timer = setTimeout(() => setSettledLink(typedLink), LINK_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [typedLink]);
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());
  const cardLink = cardFor(typedLink, settledLink, dismissed);
  return {
    cardLink,
    dismiss: () => {
      if (cardLink) setDismissed(previous => new Set(previous).add(cardLink));
    },
    linksFor: (sent: string) => sentCardLinks(cardLink, sent),
  };
}

/** The card's URL: the one typed, once it has settled, unless its card was hidden. */
export function cardFor(
  typed: string | undefined,
  settled: string | undefined,
  dismissed: ReadonlySet<string>,
): string | undefined {
  return settled && settled === typed && !dismissed.has(settled) ? settled : undefined;
}

/** The links a send of `draft` names: the card's URL, while the draft's first URL is still it. */
export function sentCardLinks(cardLink: string | undefined, draft: string): string[] {
  return cardLink && composerLinkUrl(draft) === cardLink ? [cardLink] : [];
}

/**
 * The card of the URL in the draft: a panel like the quote's (6px in from the pill's edge, its corners
 * following the pill's when it is the first thing in it), the page's picture small on the left when it has one, its
 * title on one line over its domain, and a plain × that hides the card (the URL stays in the text). Until the preview
 * comes, or if it fails, the title is the host.
 */
export function ComposerLinkCard({ url, first, onDismiss }: { url: string; first: boolean; onDismiss(): void }) {
  const preview = usePreview(url);
  // The picture that failed to load, if any: the card then shows none.
  const [failed, setFailed] = useState<string>();
  const host = hostOf(url);
  const src = preview?.imagePath ?? preview?.iconPath;
  const shown = src !== undefined && src !== failed;
  return (
    <div
      data-slot="composer-link"
      className={cn(
        'flex w-[calc(100%+0.75rem)] items-center gap-2.5 rounded-[26px] bg-foreground/6 py-1.5 ps-1.5 pe-1 text-left',
        '-mx-1.5',
        first && '-mt-1.5',
      )}
    >
      {shown && (
        // The picture whole on a white tile, its corners following the panel's.
        <div className="grid size-10 shrink-0 place-items-center overflow-hidden rounded-[20px] bg-white">
          <img
            src={src}
            alt={preview?.imageAlt ?? ''}
            decoding="async"
            className="size-full object-contain"
            onError={() => setFailed(src)}
          />
        </div>
      )}
      <div className={cn('min-w-0 flex-1', !shown && 'ps-1.5')}>
        <p className="truncate font-medium text-[15px] leading-5">{preview?.title || host}</p>
        <p className="truncate text-[15px] text-muted-foreground leading-5">{host}</p>
      </div>
      <button
        type="button"
        aria-label={t('Remove link preview')}
        title={t('Remove link preview')}
        onClick={onDismiss}
        className="grid size-8 shrink-0 place-items-center text-foreground hover:opacity-70"
      >
        <X className="size-4.5" />
      </button>
    </div>
  );
}
