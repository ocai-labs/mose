import { AlignJustify } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useSidebar } from '@/components/ui/sidebar';
import { type ListHint, listHint } from '@/lib/chat/topics.ts';
import { useAppState } from '@/lib/connection/context.ts';
import { FLOATING_CONTROL, SOFT_SHADOW } from '@/lib/floating.ts';
import { t } from '@/lib/i18n.ts';
import { cn } from '@/lib/utils';

/** The list's hint (listHint) for the buttons that open it. */
export const useListHint = (): ListHint => useAppState(state => listHint(state.topics));

/** The hint as a dot on the button's icon: the warning color when a topic needs the user, else the accent. */
export function HintDot({ hint }: { hint: ListHint }) {
  if (!hint) return null;
  return (
    <span
      className={cn('absolute top-0 -right-0.5 size-2 rounded-full', hint === 'waiting' ? 'bg-warning' : 'bg-primary')}
    />
  );
}

/**
 * The "Chats" pill: while the conversation list is folded on a computer, it floats at the chat's top left and opens the
 * list again. A dot on its icon says a side chat has something unread or needs the user. It has the floating fill
 * without blur or border, the soft shadow, and a three-line icon in the secondary text color. (A phone opens the list
 * from the menu button, which carries the same dot.)
 */
export function ChatsButton({ className }: { className?: string }) {
  const left = useSidebar();
  const hint = useListHint();
  if (left.isMobile || left.open) return null;
  return (
    <Button
      variant="secondary"
      className={cn(
        'pointer-events-auto h-9 gap-2 rounded-full ps-3 pe-3.5 font-medium text-body',
        FLOATING_CONTROL,
        SOFT_SHADOW,
        // Chats doesn't change while hovered.
        'border-0 backdrop-blur-none hover:after:bg-transparent',
        className,
      )}
      aria-label={
        hint === 'waiting' ? t('Chats, needs you') : hint === 'unread' ? t('Chats, unread messages') : t('Chats')
      }
      onClick={() => left.setOpen(true)}
    >
      <span className="relative">
        <AlignJustify className="size-5 text-muted-foreground" strokeWidth={1.75} />
        <HintDot hint={hint} />
      </span>
      {t('Chats')}
    </Button>
  );
}
