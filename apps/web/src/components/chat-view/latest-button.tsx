import { ChevronDown } from 'lucide-react';
import { useMemo } from 'react';
import { MessageScrollerButton, useMessageScrollerVisibility } from '@/components/ui/message-scroller';
import type { Entry } from '@/lib/chat/stream.ts';
import { SOFT_SHADOW } from '@/lib/floating.ts';
import { t } from '@/lib/i18n.ts';
import { cn } from '@/lib/utils';

export const entryId = (entry: Entry) => (entry.type === 'message' ? entry.item.id : entry.id);

/** A user message, an agent reply or a reminder: what the Latest button counts. Steps, notices and a scheduled run's
 * header are not counted (its answer is). */
const isMessage = (entry: Entry) =>
  entry.type === 'message' &&
  (entry.item.kind === 'user' || entry.item.kind === 'agent' || entry.item.kind === 'reminder');

/**
 * Back to the newest message, as a blue pill: "N messages" with a chevron after it while two or more messages are
 * wholly below the view, "See more" while one is, and nothing once none is (even if the view is not quite at the
 * bottom). A click jumps to the end in one go.
 */
export function LatestButton({ entries }: { entries: readonly Entry[] }) {
  const { visibleMessageIds } = useMessageScrollerVisibility();
  const below = useMemo(() => {
    const visible = new Set(visibleMessageIds);
    if (visible.size === 0) return 0;
    const last = entries.findLastIndex(entry => visible.has(entryId(entry)));
    return last < 0 ? 0 : entries.slice(last + 1).filter(isMessage).length;
  }, [entries, visibleMessageIds]);
  const label = below > 1 ? t('{count} messages', { count: below > 99 ? '99+' : below }) : t('See more');
  return (
    <MessageScrollerButton
      behavior="auto"
      variant="default"
      size="sm"
      className={cn(
        'bottom-[17px]! h-8 gap-0.5 rounded-full border-0 bg-[#0074e8] ps-3 pe-2.5 font-normal text-subheadline text-white hover:bg-[#0074e8] hover:text-white hover:brightness-95',
        SOFT_SHADOW,
        below === 0 &&
          'data-[active=true]:pointer-events-none data-[active=true]:translate-y-full data-[active=true]:scale-95 data-[active=true]:opacity-0',
      )}
    >
      {/* The label is smaller and bolder than the button's own 14px: 11px semibold on a 13px line. */}
      <span className="font-semibold text-caption-2">{label}</span>
      <span className="grid size-5 place-items-center">
        <ChevronDown className="size-3.75" />
      </span>
    </MessageScrollerButton>
  );
}
