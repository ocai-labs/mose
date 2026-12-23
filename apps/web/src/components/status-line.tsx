// The status line: a colored dot and a few words about the link to the host, under the agent's name. It goes away
// when the link is back.
import { STATUS_TONE, type StatusKind } from '@/lib/chat/situation.ts';
import { useSituation } from '@/lib/connection/context.ts';
import { t } from '@/lib/i18n.ts';
import { cn } from '@/lib/utils';

export type StatusDot = 'gray' | 'red';

const dots: Record<StatusDot, string> = {
  gray: 'bg-muted-foreground',
  red: 'bg-destructive',
};

/** The words for a status kind. */
export function statusText(kind: StatusKind): string {
  if (kind === 'connecting') return t('Connecting to your computer');
  return t("Can't reach your computer");
}

export interface Status {
  dot: StatusDot;
  text: string;
}

/** The situation's status in words; undefined when there is none. */
export function useStatus(): Status | undefined {
  const { status } = useSituation();
  return status ? { dot: STATUS_TONE[status], text: statusText(status) } : undefined;
}

/** A dot and one line of text; `live` (the default) announces changes, off where a live region elsewhere does. */
export function StatusLine({ dot, text, className, live = true }: Status & { className?: string; live?: boolean }) {
  return (
    <span role={live ? 'status' : undefined} className={cn('flex min-w-0 items-center gap-1.5', className)}>
      <span className={cn('size-1.5 shrink-0 rounded-full', dots[dot])} data-dot={dot} />
      <span className="min-w-0 truncate">{text}</span>
    </span>
  );
}
