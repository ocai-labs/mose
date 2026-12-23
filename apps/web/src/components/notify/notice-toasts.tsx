// The notices the host pops up (agent.notify): the review said something, or a reminder went off. The
// session decides which show and closes each after NOTICE_MS; at most MAX_TOASTS, stacked at the chat's bottom right
// just above its composer, newest last: clear of the chat's header (the panel's toggles) and of the agent panel.
import type { AgentNotice } from '@mose/protocol';
import { Bell, MessageSquareText, X } from 'lucide-react';
import { type RefObject, useLayoutEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '@/components/ui/button';
import { useAppState, useServices } from '@/lib/connection/context.ts';
import { type NoticeToast, noticeTitle, type Session } from '@/lib/connection/session.ts';
import { t } from '@/lib/i18n.ts';
import { cn } from '@/lib/utils';

/** Open: the notice's conversation (or the failure toast if that topic is gone), and the notice closes. */
export function openNotice(session: Session, toast: NoticeToast) {
  session.dismissToast(toast.key);
  session.openLinked(toast.notice.conversation);
}

interface NoticeCardProps {
  notice: AgentNotice;
  onOpen(): void;
  onDismiss(): void;
}

/** One notice: its icon, heading and a few lines of text, Open, and a close button. */
export function NoticeCard({ notice, onOpen, onDismiss }: NoticeCardProps) {
  const Icon = notice.kind === 'reminder' ? Bell : MessageSquareText;
  return (
    <div
      role="status"
      className="pointer-events-auto flex w-80 max-w-full gap-3 rounded-2xl border bg-popover p-3 font-sans text-popover-foreground shadow-lg"
    >
      <span className="grid size-8 shrink-0 place-items-center rounded-full bg-primary/10 text-primary">
        <Icon className="size-4" />
      </span>
      <div className="flex min-w-0 flex-1 flex-col items-start gap-1">
        <div className="max-w-full truncate font-medium text-subheadline">{noticeTitle(notice)}</div>
        {notice.text && (
          <div className="wrap-anywhere line-clamp-3 text-caption-1 text-muted-foreground">{notice.text}</div>
        )}
        <Button size="xs" variant="secondary" className="mt-1" onClick={onOpen}>
          {t('Open')}
        </Button>
      </div>
      <button
        type="button"
        aria-label={t('Dismiss')}
        title={t('Dismiss')}
        className="self-start text-muted-foreground hover:text-foreground"
        onClick={onDismiss}
      >
        <X className="size-4" />
      </button>
    </div>
  );
}

/** Room under the stack, above the composer. */
const COMPOSER_GAP = 8;

/**
 * Where the stack goes: across the chat's column (beside an open browser, the narrow chat; on a phone, or with the
 * chat folded away, the whole main area), its bottom just above the composer (the column's bottom when there is none).
 * Measured only while `active`, again when the window, the column or the composer changes size, or the chat is
 * replaced (another conversation).
 */
function useStackBox(column: RefObject<HTMLElement | null> | undefined, active: boolean) {
  const [box, setBox] = useState<{ left: number; width: number; bottom: number }>();
  useLayoutEffect(() => {
    const area = column?.current;
    if (!active || !area) return;
    const sizes = new ResizeObserver(() => measure());
    function measure() {
      const chat = area!.firstElementChild;
      const target = chat instanceof HTMLElement && chat.offsetWidth > 0 ? chat : area!;
      const rect = target.getBoundingClientRect();
      const composer = target.querySelector('[data-composer]');
      const shown = composer instanceof HTMLElement && composer.offsetHeight > 0;
      if (shown) sizes.observe(composer);
      const top = shown ? composer.getBoundingClientRect().top : rect.bottom;
      setBox({ left: rect.left, width: rect.width, bottom: window.innerHeight - top + COMPOSER_GAP });
    }
    measure();
    sizes.observe(area);
    const children = new MutationObserver(measure);
    children.observe(area, { childList: true });
    window.addEventListener('resize', measure);
    return () => {
      sizes.disconnect();
      children.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [column, active]);
  return box;
}

/** The notices showing, in a column; nothing when there are none. */
export function NoticeStack({ column }: { column?: RefObject<HTMLElement | null> }) {
  const toasts = useAppState(state => state.toasts);
  const { session } = useServices();
  const box = useStackBox(column, toasts.length > 0);
  if (toasts.length === 0) return null;
  return (
    <section
      aria-label={t('Notifications')}
      className={cn(
        'pointer-events-none fixed z-[60] flex flex-col items-end gap-2 px-4',
        !box && 'inset-x-0 bottom-28 sm:left-auto',
      )}
      style={box ? { left: box.left, width: box.width, bottom: box.bottom } : undefined}
    >
      {toasts.map(toast => (
        <NoticeCard
          key={toast.key}
          notice={toast.notice}
          onOpen={() => openNotice(session, toast)}
          onDismiss={() => session.dismissToast(toast.key)}
        />
      ))}
    </section>
  );
}

/** The notices, above the page and its dialogs; `column` is the main area (the shell's), where the chat is. */
export function NoticeToasts({ column }: { column: RefObject<HTMLElement | null> }) {
  return createPortal(<NoticeStack column={column} />, document.body);
}
