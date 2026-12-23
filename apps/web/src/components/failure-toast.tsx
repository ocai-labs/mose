// The failure toast: an action the user just took failed and there is nothing else to do.
// One at a time (session.fail replaces it), for 4 s or until clicked.
import { CircleX } from 'lucide-react';
import { type RefObject, useLayoutEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useAppState, useServices } from '@/lib/connection/context.ts';
import { t } from '@/lib/i18n.ts';
import { cn } from '@/lib/utils';

/** The failure toast's look: a red circled × and one line, on the popover surface; a click closes it. */
export function FailurePill({ text, onDismiss }: { text: string; onDismiss(): void }) {
  return (
    <div
      role="alert"
      className="pointer-events-auto max-w-full rounded-full border bg-popover font-sans text-popover-foreground text-subheadline shadow-lg"
    >
      <button
        type="button"
        title={t('Dismiss')}
        className="flex max-w-full items-center gap-2 px-4 py-2"
        onClick={onDismiss}
      >
        <CircleX className="size-4 shrink-0 fill-destructive text-popover" />
        <span className="min-w-0 truncate">{text}</span>
      </button>
    </div>
  );
}

/**
 * Where the chat column is on screen: the main area's first column (beside an open browser, the fixed-width chat; on
 * a phone, where that column is hidden, the whole area). Measured only while `active`.
 */
function useColumnBox(column: RefObject<HTMLElement | null>, active: boolean) {
  const [box, setBox] = useState<{ top: number; left: number; width: number }>();
  useLayoutEffect(() => {
    const area = column.current;
    if (!active || !area) return;
    const measure = () => {
      const chat = area.firstElementChild;
      const rect = (chat instanceof HTMLElement && chat.offsetWidth > 0 ? chat : area).getBoundingClientRect();
      setBox({ top: rect.top, left: rect.left, width: rect.width });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(area);
    window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [column, active]);
  return box;
}

/**
 * The failure toast (session.fail): centered on the chat column just under the agent's avatar and name. Above dialogs
 * too, since a dialog's action may be the one that failed.
 */
export function FailureToast({ column }: { column: RefObject<HTMLElement | null> }) {
  const failure = useAppState(state => state.failure);
  const { session } = useServices();
  const box = useColumnBox(column, failure !== null);
  if (!failure) return null;
  return createPortal(
    <div
      className={cn('pointer-events-none fixed z-[60] flex justify-center px-4', !box && 'inset-x-0 top-18')}
      style={box ? { top: `calc(${box.top}px + 4.5rem)`, left: box.left, width: box.width } : undefined}
    >
      <FailurePill key={failure.key} text={failure.text} onDismiss={() => session.dismissFailure()} />
    </div>,
    document.body,
  );
}
