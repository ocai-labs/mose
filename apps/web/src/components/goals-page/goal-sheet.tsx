// One goal: its status buttons, latest progress, what it is, the scheduled tasks that track it, and its activity by
// day. Asked again whenever the goal changes (agent.goals moves its updatedAt), so it never shows a stale timeline.
import type { GoalDetail, GoalEvent, GoalStatus, GoalSummary, ScheduleView } from '@mose/protocol';
import {
  CalendarClock,
  CircleDot,
  Flag,
  Link2,
  type LucideIcon,
  MessageSquare,
  Pencil,
  Play,
  StickyNote,
  TrendingUp,
} from 'lucide-react';
import { useState } from 'react';
import { LoadError } from '@/components/load-error.tsx';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Progress, ProgressValue } from '@/components/ui/progress';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Spinner } from '@/components/ui/spinner';
import { usePage } from '@/hooks/use-page.ts';
import { useRequest } from '@/hooks/use-request.ts';
import { useTimeZone } from '@/hooks/use-time-zone.ts';
import { groupByDay } from '@/lib/chat/activity.ts';
import { scheduleLine, whenLabel } from '@/lib/chat/schedule.ts';
import { useAppState, useServices, useSituation } from '@/lib/connection/context.ts';
import { clockTime } from '@/lib/format.ts';
import { eventLabel, goalCategoryLabel, goalStatusLabel, type StatusAction, statusActions } from '@/lib/goals.ts';
import { t } from '@/lib/i18n.ts';
import { cn } from '@/lib/utils';
import { GoalStatusDot } from './goal-style.tsx';

const EVENT_ICONS: Record<GoalEvent['kind'], LucideIcon> = {
  created: Flag,
  progress: TrendingUp,
  note: StickyNote,
  status: CircleDot,
  run: Play,
  link: Link2,
  thread: MessageSquare,
  edit: Pencil,
};

interface GoalSheetProps {
  goalId: string | undefined;
  /** What the list knows, for the header until the detail comes. */
  summary: GoalSummary | undefined;
  onClose(): void;
}

export function GoalSheet({ goalId, summary, onClose }: GoalSheetProps) {
  const { session } = useServices();
  const zone = useTimeZone();
  const offline = useSituation().blocked.actions;
  const [busy, setBusy] = useState(false);
  const [{ data: goal, error }, setGoal, retry] = useRequest<GoalDetail>(
    goalId && !offline ? () => session.domains.goals.detail(goalId) : undefined,
    [session, goalId, offline, summary?.updatedAt],
  );
  const shown = goal?.id === goalId ? goal : undefined;
  const header = shown ?? summary;

  const setStatus = async (status: GoalStatus) => {
    if (!shown) return;
    setBusy(true);
    try {
      setGoal({ data: await session.domains.goals.setStatus(shown.id, status) });
    } catch (failure) {
      session.fail((failure as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet open={goalId !== undefined} onOpenChange={open => !open && onClose()}>
      <SheetContent side="right" className="gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-xl">
        <SheetHeader className="border-b pr-12">
          <SheetTitle className="wrap-anywhere">{header?.title ?? t('Goals')}</SheetTitle>
          {header && (
            <SheetDescription render={<div />} className="flex flex-wrap items-center gap-2">
              <Badge variant="outline">{goalCategoryLabel(header.category)}</Badge>
              <Badge variant="secondary" className="gap-1.5">
                <GoalStatusDot status={header.status} className="size-1.5" />
                {goalStatusLabel(header.status)}
              </Badge>
              <span className="text-caption-1">{t('Set {time}', { time: whenLabel(header.createdAt, zone) })}</span>
            </SheetDescription>
          )}
          {shown && (
            <div className="mt-2 flex flex-wrap gap-2">
              {statusActions(shown.status).map(action => (
                <StatusButton
                  key={action.status}
                  action={action}
                  disabled={busy || offline}
                  onConfirm={() => void setStatus(action.status)}
                />
              ))}
            </div>
          )}
        </SheetHeader>
        <ScrollArea className="min-h-0 flex-1">
          <div className="flex flex-col gap-6 px-6 py-5 text-subheadline">
            {error && <LoadError reason={error} onRetry={retry} />}
            {!shown && !error && !offline && (
              <p className="flex items-center gap-2 text-muted-foreground">
                <Spinner />
                {t('Loading…')}
              </p>
            )}
            {shown && !error && <GoalBody goal={shown} onClose={onClose} />}
          </div>
        </ScrollArea>
      </SheetContent>
    </Sheet>
  );
}

/** A status change; Mark complete and Drop ask first. */
function StatusButton({ action, disabled, onConfirm }: { action: StatusAction; disabled: boolean; onConfirm(): void }) {
  const [asking, setAsking] = useState(false);
  const variant = action.status === 'done' ? 'default' : 'outline';
  if (!action.confirm)
    return (
      <Button variant={variant} size="sm" disabled={disabled} onClick={onConfirm}>
        {action.label}
      </Button>
    );
  return (
    <AlertDialog open={asking} onOpenChange={setAsking}>
      <AlertDialogTrigger render={<Button variant={variant} size="sm" disabled={disabled} />}>
        {action.label}
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{action.label}</AlertDialogTitle>
          <AlertDialogDescription>{action.confirm}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t('Cancel')}</AlertDialogCancel>
          <AlertDialogAction
            variant={action.status === 'dropped' ? 'destructive' : 'default'}
            disabled={disabled}
            onClick={() => {
              setAsking(false);
              onConfirm();
            }}
          >
            {action.label}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function GoalBody({ goal, onClose }: { goal: GoalDetail; onClose(): void }) {
  const zone = useTimeZone();
  const progress = goal.timeline.find(event => event.kind === 'progress');
  const sections: [string, string | undefined][] = [
    [t('Why'), goal.description.why],
    [t('Done when'), goal.description.success],
    [t('Limits'), goal.description.constraints],
    [t('How it is tracked'), goal.description.tracking],
  ];
  return (
    <>
      {progress && (
        <section aria-label={t('Latest progress')}>
          <h3 className="mb-2 font-semibold">{t('Latest progress')}</h3>
          <p className="wrap-anywhere">{goal.latest}</p>
          {goal.percent !== undefined && (
            <Progress
              value={goal.percent}
              aria-label={t('Progress')}
              className="mt-2 flex-nowrap items-center gap-2 *:data-[slot=progress-track]:h-1.5 **:data-[slot=progress-indicator]:rounded-full *:data-[slot=progress-track]:bg-secondary"
            >
              <ProgressValue className="order-last ml-0 text-caption-1 normal-nums" />
            </Progress>
          )}
          <p className="mt-1 text-caption-1 text-muted-foreground">{whenLabel(progress.at, zone)}</p>
        </section>
      )}
      <section aria-label={t('About this goal')} className="flex flex-col gap-3">
        <p className="wrap-anywhere whitespace-pre-line">{goal.description.what}</p>
        {sections.map(
          ([label, text]) =>
            text && (
              <div key={label}>
                <h4 className="font-medium text-caption-1 text-muted-foreground">{label}</h4>
                <p className="wrap-anywhere whitespace-pre-line">{text}</p>
              </div>
            ),
        )}
      </section>
      <LinkedTasks ids={goal.scheduleIds} onClose={onClose} />
      <Timeline events={goal.timeline} />
    </>
  );
}

function LinkedTasks({ ids, onClose }: { ids: readonly string[]; onClose(): void }) {
  const all = useAppState(state => state.schedules);
  const tasks = ids.map(id => all.find(s => s.id === id)).filter((s): s is ScheduleView => s !== undefined);
  return (
    <section aria-label={t('Scheduled tasks')}>
      <h3 className="mb-2 font-semibold">{t('Scheduled tasks')}</h3>
      {tasks.length === 0 ? (
        <p className="text-muted-foreground">
          {t('No scheduled task tracks this goal yet. Ask the agent in chat to check on it regularly.')}
        </p>
      ) : (
        <ul className="flex flex-col gap-1 rounded-2xl border p-1.5">
          {tasks.map(task => (
            <LinkedTask key={task.id} task={task} onClose={onClose} />
          ))}
        </ul>
      )}
    </section>
  );
}

function LinkedTask({ task, onClose }: { task: ScheduleView; onClose(): void }) {
  const zone = useTimeZone();
  const { session } = useServices();
  const { go } = usePage();
  const live = task.status === 'active' || task.status === 'paused';
  return (
    <li className={cn('flex gap-3 rounded-xl px-2 py-2', task.status !== 'active' && 'opacity-70')}>
      <span className="grid size-8 shrink-0 place-items-center rounded-full bg-secondary text-muted-foreground">
        {task.running ? <Spinner className="text-primary" /> : <CalendarClock className="size-4" />}
      </span>
      <div className="min-w-0 flex-1">
        <div className="wrap-anywhere font-medium">{task.title}</div>
        <div className="wrap-anywhere text-caption-1 text-muted-foreground leading-relaxed">
          {live ? scheduleLine(task, zone) : goalTaskEnded(task)}
        </div>
      </div>
      <Button
        variant="ghost"
        size="icon-xs"
        className="rounded-full text-muted-foreground"
        aria-label={t('Open its chat')}
        title={t('Open its chat')}
        onClick={() => {
          onClose();
          session.open(task.conversation);
          go('chat');
        }}
      >
        <MessageSquare />
      </Button>
    </li>
  );
}

const goalTaskEnded = (task: ScheduleView) => (task.status === 'done' ? t('Finished') : t('Cancelled'));

function Timeline({ events }: { events: readonly GoalEvent[] }) {
  const zone = useTimeZone();
  return (
    <section aria-label={t('Activity')}>
      <h3 className="mb-1 font-semibold">{t('Activity')}</h3>
      {groupByDay(events, zone).map(day => (
        <div key={day.label}>
          <div className="pt-3 pb-1 font-medium text-caption-1 text-muted-foreground tracking-wide">{day.label}</div>
          <ol className="flex flex-col">
            {day.items.map((event, index) => {
              const Icon = EVENT_ICONS[event.kind];
              return (
                // biome-ignore lint/suspicious/noArrayIndexKey: events have no id and the same time can repeat
                <li key={`${event.at}-${index}`} className="flex gap-3 py-1.5">
                  <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                  <div className="min-w-0 flex-1">
                    <div className="wrap-anywhere">{event.text}</div>
                    <div className="text-caption-1 text-muted-foreground">
                      {eventLabel(event.kind)} · {clockTime(event.at, zone)}
                    </div>
                  </div>
                </li>
              );
            })}
          </ol>
        </div>
      ))}
    </section>
  );
}
