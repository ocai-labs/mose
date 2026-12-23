import { MAIN, type RunStatus, type ScheduleView } from '@mose/protocol';
import { ChevronDown, MessageSquare, Target } from 'lucide-react';
import { useEffect, useState } from 'react';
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
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { runLabel, schedulePlan, whenLabel } from '@/lib/chat/schedule.ts';
import { useAppState, useServices, useSituation } from '@/lib/connection/context.ts';
import type { ScheduleAction } from '@/lib/connection/session.ts';
import { t } from '@/lib/i18n.ts';
import { cn } from '@/lib/utils';

/** The status pill: running, or its status. */
function badge(schedule: ScheduleView): [label: string, tone: string] {
  if (schedule.running) return [t('Running'), 'bg-primary/15 text-primary'];
  switch (schedule.status) {
    case 'active':
      return [t('Scheduled'), 'bg-success/15 text-success'];
    case 'paused':
      return [t('Paused'), 'bg-muted text-muted-foreground'];
    case 'done':
      return [t('Ended'), 'bg-muted text-muted-foreground'];
    case 'cancelled':
      return [t('Cancelled'), 'bg-muted text-muted-foreground'];
  }
}

const DOT: Record<RunStatus, string> = {
  failed: 'bg-destructive',
  blocked: 'bg-destructive',
  needs_user: 'bg-warning',
  skipped: 'bg-muted-foreground',
  sent: 'bg-success',
  done: 'bg-success',
  no_change: 'bg-success',
};
const dot = (status: RunStatus | undefined) => (status === undefined ? 'animate-pulse bg-primary' : DOT[status]);

/** Runs shown before Show more. */
const SHOWN = 5;

interface ScheduleDialogProps {
  schedule: ScheduleView | undefined;
  onClose(): void;
  /** Opens the conversation the schedule belongs to. */
  onOpen(conversation: string): void;
}

/** One schedule, opened from Upcoming: status, plan, its runs newest first, and what can be done with it (Run now,
 * Pause or Resume, Cancel after a question, open its chat); the row itself carries no buttons. A refused action comes
 * back as the failure toast. */
export function ScheduleDialog({ schedule, onClose, onOpen }: ScheduleDialogProps) {
  const { session } = useServices();
  const offline = useSituation().blocked.actions;
  // The goal this task tracks (a goal lists the schedules that track it).
  const goal = useAppState(state => state.goals.list?.find(goal => schedule && goal.scheduleIds.includes(schedule.id)));
  const [all, setAll] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const id = schedule?.id;
  // biome-ignore lint/correctness/useExhaustiveDependencies: resets "show all" and the cancel question whenever a different schedule opens
  useEffect(() => {
    setAll(false);
    setConfirming(false);
  }, [id]);
  return (
    <Dialog
      open={schedule !== undefined}
      onOpenChange={next => {
        if (!next) onClose();
      }}
    >
      {schedule && (
        <DialogContent className="gap-4 sm:max-w-md">
          <ScheduleDetails
            schedule={schedule}
            goal={goal?.title}
            offline={offline}
            all={all}
            onShowAll={() => setAll(true)}
            confirming={confirming}
            onConfirming={setConfirming}
            onAction={action => {
              session.scheduleAction(schedule.id, action);
              if (action === 'cancel') onClose();
            }}
            onOpen={() => {
              onClose();
              onOpen(schedule.conversation);
            }}
          />
        </DialogContent>
      )}
    </Dialog>
  );
}

export interface ScheduleDetailsProps {
  schedule: ScheduleView;
  /** The title of the goal it tracks, if any. */
  goal?: string | undefined;
  /** No link to the host: nothing can be done. */
  offline: boolean;
  /** Every run, not just the latest five. */
  all: boolean;
  onShowAll(): void;
  /** The cancel question is open. */
  confirming: boolean;
  onConfirming(open: boolean): void;
  onAction(action: ScheduleAction): void;
  onOpen(): void;
  zone?: string | undefined;
  now?: number;
}

/** The dialog's inside. */
export function ScheduleDetails(props: ScheduleDetailsProps) {
  const { schedule, goal, all, onShowAll, onOpen, zone, now = Date.now() } = props;
  const [label, tone] = badge(schedule);
  const runs = [...(schedule.runs ?? [])].reverse();
  const shown = all ? runs : runs.slice(0, SHOWN);
  // A one-off's plan already says its time, unless it was put off (a skipped run retries later).
  const planned = schedule.timing?.type === 'once' ? schedule.timing.at : undefined;
  const next =
    schedule.status === 'active' && schedule.nextAt && !(planned && Date.parse(planned) === Date.parse(schedule.nextAt))
      ? ` · ${t('Next {time}', { time: whenLabel(schedule.nextAt, zone, now) })}`
      : '';
  return (
    <>
      <DialogHeader>
        <span className={cn('w-fit rounded-full px-2 py-0.5 font-medium text-caption-1', tone)}>{label}</span>
        <DialogTitle className="text-body leading-snug">{schedule.title}</DialogTitle>
        <DialogDescription>
          {schedulePlan(schedule, zone, now)}
          {next}
        </DialogDescription>
      </DialogHeader>
      {schedule.text.trim() && schedule.text.trim() !== schedule.title.trim() && (
        <p className="line-clamp-4 whitespace-pre-wrap text-muted-foreground text-subheadline">{schedule.text}</p>
      )}
      {goal && (
        <p className="flex min-w-0 items-center gap-1.5 text-muted-foreground text-subheadline">
          <Target className="size-4 shrink-0" />
          <span className="truncate">{t('Goal: {title}', { title: goal })}</span>
        </p>
      )}
      <Collapsible defaultOpen>
        <CollapsibleTrigger className="group/runs flex items-center gap-1 text-muted-foreground text-subheadline hover:text-foreground">
          {t('Runs')}
          <ChevronDown className="size-4 transition-transform group-data-[panel-open]/runs:rotate-180" />
        </CollapsibleTrigger>
        <CollapsibleContent>
          {runs.length ? (
            <ol className="mt-2 flex flex-col">
              {shown.map((run, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: runs have no id and the same time can repeat; the index disambiguates
                <li key={`${run.at}-${index}`} className="flex gap-2.5 py-1.5 text-subheadline">
                  <span className={cn('mt-1.5 size-2 shrink-0 rounded-full', dot(run.status))} />
                  <span className="min-w-0 flex-1">
                    <span className="block">{runLabel(run)}</span>
                    {run.result && run.status !== 'sent' && (
                      <span className="line-clamp-2 text-caption-1 text-muted-foreground">{run.result}</span>
                    )}
                  </span>
                  <span className="shrink-0 text-caption-1 text-muted-foreground">{whenLabel(run.at, zone, now)}</span>
                </li>
              ))}
              {!all && runs.length > SHOWN && (
                <li>
                  <Button variant="ghost" size="sm" className="w-full" onClick={onShowAll}>
                    {t('Show more')}
                  </Button>
                </li>
              )}
            </ol>
          ) : (
            <p className="mt-2 text-muted-foreground text-subheadline">{t('Has not run yet')}</p>
          )}
        </CollapsibleContent>
      </Collapsible>
      <Button variant="ghost" size="sm" className="w-fit text-muted-foreground" onClick={onOpen}>
        <MessageSquare />
        {schedule.conversation === MAIN ? t('Open main chat') : t('Open its side chat')}
      </Button>
      <ScheduleActions {...props} />
    </>
  );
}

/** Run now (tasks), Pause or Resume, and Cancel after a question; only while it is active or paused. */
export function ScheduleActions({ schedule, offline, confirming, onConfirming, onAction }: ScheduleDetailsProps) {
  if (schedule.status !== 'active' && schedule.status !== 'paused') return null;
  const paused = schedule.status === 'paused';
  const noun = schedule.kind === 'reminder';
  return (
    <DialogFooter className="m-0 flex-row gap-2 rounded-none border-0 bg-transparent p-0 sm:justify-stretch">
      {schedule.kind === 'task' && (
        <Button
          variant="secondary"
          className="flex-1 rounded-full"
          disabled={schedule.running || offline}
          onClick={() => onAction('runNow')}
        >
          {t('Run now')}
        </Button>
      )}
      <Button
        variant="secondary"
        className="flex-1 rounded-full"
        disabled={offline}
        onClick={() => onAction(paused ? 'resume' : 'pause')}
      >
        {paused ? t('Resume') : t('Pause')}
      </Button>
      <AlertDialog open={confirming} onOpenChange={onConfirming}>
        <AlertDialogTrigger
          render={
            <Button
              variant="destructive"
              disabled={offline}
              className="flex-1 rounded-full bg-destructive text-white hover:bg-destructive/90 dark:bg-destructive dark:hover:bg-destructive/90"
            />
          }
        >
          {noun ? t('Cancel reminder') : t('Cancel task')}
        </AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{noun ? t('Cancel this reminder?') : t('Cancel this task?')}</AlertDialogTitle>
            <AlertDialogDescription>{t('It will not run again. This cannot be undone.')}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{noun ? t('Keep reminder') : t('Keep task')}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={offline}
              onClick={() => {
                onConfirming(false);
                onAction('cancel');
              }}
            >
              {noun ? t('Cancel reminder') : t('Cancel task')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </DialogFooter>
  );
}
