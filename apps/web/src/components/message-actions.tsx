import { Menu } from '@base-ui/react/menu';
import { Check, Copy, Ellipsis, Reply } from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { messageTimeLabel } from '@/lib/chat/message-time.ts';
import { copyText } from '@/lib/clipboard.ts';
import { t } from '@/lib/i18n.ts';
import { cn } from '@/lib/utils';

const actionButton =
  'grid size-6 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-secondary hover:text-foreground data-popup-open:bg-secondary data-popup-open:text-foreground';

/**
 * A message bubble with its hover actions: Reply, and More (the message time, then Copy, or `copyLabel` such as Copy
 * Link). Right-clicking the bubble opens the same menu at the pointer; with text selected, the browser's own menu stays
 * so the selection can be copied.
 */
export function MessageActions({
  text,
  at,
  zone,
  side,
  copyLabel,
  onReply,
  children,
}: {
  text: string;
  copyLabel?: string | undefined;
  at?: string | undefined;
  zone?: string | undefined;
  side: 'agent' | 'user';
  onReply(text: string): void;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [point, setPoint] = useState<{ x: number; y: number }>();
  const [copied, setCopied] = useState(false),
    [copyError, setCopyError] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  // A zero-size box at the pointer; without one the menu sits under the More button.
  const anchor = useMemo(
    () => point && { getBoundingClientRect: () => DOMRect.fromRect({ x: point.x, y: point.y, width: 0, height: 0 }) },
    [point],
  );
  const time = at ? messageTimeLabel(at, zone) : undefined;
  const copy = async () => {
    try {
      await copyText(text);
      setCopied(true);
      setCopyError(false);
    } catch {
      setCopyError(true);
    }
  };
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: right-click opens the same actions as the visible buttons, which keyboard users reach directly
    <div
      className={cn('group/actions relative w-fit min-w-0', side === 'user' ? 'max-w-[80%]' : 'max-w-[85%]')}
      data-slot="message-actions"
      data-side={side}
      onContextMenu={event => {
        if (window.getSelection()?.toString()) return;
        event.preventDefault();
        setPoint({ x: event.clientX, y: event.clientY });
        setOpen(true);
      }}
    >
      {children}
      <div
        className={cn(
          'absolute top-1/2 flex -translate-y-1/2 gap-0.5 opacity-0 transition-opacity motion-reduce:transition-none [@media(hover:none)]:opacity-100',
          'group-focus-within/actions:opacity-100 group-hover/actions:opacity-100 has-data-popup-open:opacity-100',
          side === 'user' ? 'right-full flex-row-reverse pr-1.5' : 'left-full pl-1.5',
        )}
      >
        <button
          type="button"
          className={actionButton}
          aria-label={t('Reply')}
          title={t('Reply')}
          onClick={() => onReply(text)}
        >
          <Reply size={14} />
        </button>
        <Menu.Root
          open={open}
          onOpenChange={next => {
            setOpen(next);
            if (!next) setPoint(undefined);
          }}
        >
          <Menu.Trigger
            className={actionButton}
            aria-label={copied ? t('Copied') : t('More')}
            title={copyError ? t('Copy failed, try again') : t('More')}
          >
            {copied ? <Check size={14} /> : <Ellipsis size={14} />}
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Positioner
              anchor={anchor}
              side="bottom"
              align={side === 'user' ? 'end' : 'start'}
              sideOffset={4}
              className="isolate z-50"
            >
              <Menu.Popup className="data-open:fade-in-0 data-open:zoom-in-95 min-w-36 origin-(--transform-origin) rounded-xl bg-popover p-1 text-popover-foreground text-subheadline shadow-md outline-none ring-1 ring-foreground/10 data-open:animate-in">
                {time && (
                  <div className="select-none px-2.5 pt-1.5 pb-1 text-caption-1 text-muted-foreground">{time}</div>
                )}
                <Menu.Item
                  onClick={() => {
                    void copy();
                  }}
                  className="flex cursor-default select-none items-center gap-2 rounded-lg px-2.5 py-1.5 outline-none data-highlighted:bg-accent data-highlighted:text-accent-foreground"
                >
                  <Copy className="size-4" />
                  {copyLabel ?? t('Copy')}
                </Menu.Item>
              </Menu.Popup>
            </Menu.Positioner>
          </Menu.Portal>
        </Menu.Root>
        {copyError && (
          <span role="alert" className="sr-only">
            {t('Copy failed, try again')}
          </span>
        )}
      </div>
    </div>
  );
}
