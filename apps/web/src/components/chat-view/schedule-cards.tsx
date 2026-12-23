// The conversation's rows for scheduled reminders and tasks: a reminder the host posted at its time (no model turn),
// and the header of a scheduled task's run, whose answer follows it as ordinary agent messages.
import type { RunStatus } from '@mose/protocol';
import { Bell, CalendarClock } from 'lucide-react';
import { Marker, MarkerContent } from '@/components/ui/marker';
import { messageTimeLabel } from '@/lib/chat/message-time.ts';
import {
  type ReminderItem,
  type RunItem,
  type RunTone,
  reminderLateLine,
  reminderText,
  runHeading,
  runMarks,
  runStatusLabel,
  runStatusTone,
} from '@/lib/chat/schedule.ts';
import { t } from '@/lib/i18n.ts';
import { cn } from '@/lib/utils';

/** A reminder going off: a small card with a bell, its title, its message, when it went off and, if late, when it was
 * due. */
export function ReminderCard({ item }: { item: ReminderItem }) {
  const text = reminderText(item);
  const late = reminderLateLine(item);
  return (
    <div
      data-kind="reminder"
      className="flex w-fit min-w-0 max-w-[min(85%,24rem)] items-start gap-2.5 rounded-2xl bg-secondary py-2 pr-4 pl-2"
    >
      <span className="grid size-8 shrink-0 place-items-center rounded-full bg-background text-muted-foreground">
        <Bell className="size-4" aria-hidden />
      </span>
      <span className="flex min-w-0 flex-col pt-px">
        <span className="truncate font-medium text-subheadline" title={item.title}>
          {item.title}
        </span>
        {text && <span className="line-clamp-4 whitespace-pre-wrap text-footnote">{text}</span>}
        <span className="text-caption-1 text-muted-foreground">
          <time dateTime={item.at}>{t('Reminder · {time}', { time: messageTimeLabel(item.at) })}</time>
        </span>
        {late && (
          <span data-late className="text-caption-1 text-muted-foreground">
            {late}
          </span>
        )}
      </span>
    </div>
  );
}

const toneClass: Record<RunTone, string> = {
  success: 'bg-success/12 text-success',
  attention: 'bg-warning/15 text-warning',
  failure: 'bg-destructive/10 text-destructive',
  quiet: 'bg-muted text-muted-foreground',
};

export function RunStatusBadge({ status }: { status: RunStatus }) {
  return (
    <span
      data-status={status}
      className={cn('shrink-0 rounded-full px-1.5 py-px font-medium text-caption-2', toneClass[runStatusTone(status)])}
    >
      {runStatusLabel(status)}
    </span>
  );
}

/**
 * The line a scheduled task's run starts with: "Scheduled · its title · #n", whether it ran late or by Run now, and its
 * outcome once it ended. The run's prompt is the host's and is not shown.
 */
export function RunHeader({ item }: { item: RunItem }) {
  const heading = runHeading(item);
  const marks = runMarks(item);
  return (
    <Marker variant="separator" className="text-caption-1" data-kind="run">
      <MarkerContent className="flex max-w-[85%] items-center gap-1.5" title={messageTimeLabel(item.at)}>
        <CalendarClock className="size-3.5 shrink-0" aria-hidden />
        <span className="truncate">{heading}</span>
        {marks.map(mark => (
          <span key={mark} className="shrink-0">
            · {mark}
          </span>
        ))}
        {item.status && <RunStatusBadge status={item.status} />}
      </MarkerContent>
    </Marker>
  );
}
