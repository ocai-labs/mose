import type { ChatItem, TaskReport, TaskStatus, ToolStatus } from '@mose/protocol';
import { Ban, Check, Hand, Loader2, Pause, Square, TriangleAlert } from 'lucide-react';
import { type ComponentType, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Spinner } from '@/components/ui/spinner';
import { saidText } from '@/lib/chat/reply-quote.ts';
import { type StepItem, stepsPicture, stepsReport, stepsState, stepsUrl } from '@/lib/chat/stream.ts';
import { browserWait } from '@/lib/chat/turn.ts';
import { useAppState, useConversation, useCurrent, useServices, useSituation } from '@/lib/connection/context.ts';
import { t } from '@/lib/i18n.ts';
import { cn } from '@/lib/utils';
import { StepsChip } from './steps';

/** A card's state: a step's, or paused, which only a task's report says (a user message stopped it between steps). */
type CardState = ToolStatus | 'paused';

export const browserStateLabel: Record<CardState, string> = {
  running: t('Browsing'),
  paused: t('Paused'),
  user_turn: t('Waiting for you'),
  done: t('Completed'),
  error: t('Something went wrong'),
  cancelled: t('Stopped'),
};
const stateLook: Record<CardState, { icon: ComponentType<{ className?: string }>; tone: string }> = {
  running: { icon: Loader2, tone: 'bg-primary/10 text-primary [&_svg]:animate-spin' },
  paused: { icon: Pause, tone: 'bg-muted text-foreground' },
  user_turn: { icon: Hand, tone: 'bg-warning/15 text-warning' },
  done: { icon: Check, tone: 'bg-success/15 text-success' },
  error: { icon: TriangleAlert, tone: 'bg-destructive/10 text-destructive' },
  cancelled: { icon: Ban, tone: 'bg-muted text-muted-foreground' },
};

/** A task report's status as the card shows it. */
const reportState: Record<TaskStatus, CardState> = {
  running: 'running',
  paused: 'paused',
  waiting_user: 'user_turn',
  done: 'done',
  failed: 'error',
  cancelled: 'cancelled',
};

/**
 * What the card says of the task. The browser's wait can outlast the step that asked: the card is the user's turn until
 * it ends. Then the task's report says where it stands (paused is only there). Without one, while live the task is
 * browsing, whatever its last step did: a refused page is not the task failing.
 */
function cardState(
  items: readonly StepItem[],
  report: TaskReport | undefined,
  live: boolean,
  waiting: boolean,
): CardState {
  if (waiting) return 'user_turn';
  if (report) return reportState[report.status];
  return live ? 'running' : stepsState(items);
}

/** The card's title: what asked for the task, the user's message before its first step or the scheduled run it is in. */
function taskTitle(items: readonly ChatItem[], firstStep: string | undefined): string {
  const first = items.findIndex(item => item.id === firstStep);
  const request =
    first < 0 ? undefined : items.slice(0, first).findLast(item => item.kind === 'user' || item.kind === 'run');
  const asked = request?.kind === 'user' ? saidText(request.text) : request?.kind === 'run' ? request.title : '';
  return asked.replace(/\s+/g, ' ').trim().slice(0, 120) || t('Browser task');
}

/**
 * A browser task in the chat: what was asked, its state, and the way into the browser. Only the result counts: what the
 * task found is in the agent's reply, not on the card. live: the turn's live run of steps (liveSteps), the one whose
 * browser can be opened live and stopped; otherwise the saved view opens: the latest picture its steps left, never a
 * live stream, and its steps.
 */
export function BrowserCard({
  items,
  notes = [],
  live,
  onOpen,
  onReply,
}: {
  items: StepItem[];
  /** The agent's narration between the task's steps; the newest shows as the status while the task runs. */
  notes?: readonly string[];
  live: boolean;
  onOpen(): void;
  onReply(text: string): void;
}) {
  const { session } = useServices();
  const offline = useSituation().blocked.actions;
  const conversation = useCurrent();
  const chat = useConversation();
  const holder = useAppState(state => state.holder);
  const turn = chat.turn;
  const title = taskTitle(chat.items, items[0]?.id);
  const picture = stepsPicture(items);
  const report = stepsReport(items);
  const url = report?.finalUrl ?? stepsUrl(items);
  const userHolds = live && holder === 'user';
  const shown = cardState(items, report, live, userHolds || (live && Boolean(browserWait(turn))));
  const label = userHolds ? t('You are in control') : browserStateLabel[shown];
  const narration = shown === 'running' ? notes.at(-1)?.replace(/\s+/g, ' ').trim() : undefined;
  const status = narration || t('Browser · {status}', { status: label });
  const { icon: Icon, tone } = stateLook[shown];
  const canStop = live && Boolean(turn?.canInterrupt);
  const [open, setOpen] = useState(false);
  const [stopping, setStopping] = useState(false);
  // Stopping is only a guess until the host answers: any new turn snapshot ends it.
  const seq = turn?.seq;
  // biome-ignore lint/correctness/useExhaustiveDependencies: seq is the trigger, not a value read
  useEffect(() => setStopping(false), [seq]);
  const openPreview = () => (live ? onOpen() : setOpen(true));
  return (
    <>
      <Card size="sm" data-state={shown} className="w-full max-w-sm gap-3">
        <div className="flex items-center gap-3 px-3">
          <span className={cn('grid size-8 shrink-0 place-items-center rounded-full [&_svg]:size-4', tone)}>
            <Icon />
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate font-medium" title={title}>
              {title}
            </p>
            <p className="truncate text-caption-1 text-muted-foreground" role={live ? 'status' : undefined}>
              {status}
            </p>
          </div>
          {canStop && (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t('Stop browser task')}
              disabled={stopping || offline}
              onClick={() => {
                setStopping(true);
                session.interrupt(conversation);
              }}
            >
              {stopping ? <Spinner /> : <Square />}
            </Button>
          )}
        </div>
        {(live || picture) && (
          <div className="grid px-3">
            <Button variant="outline" size="sm" onClick={openPreview}>
              {live ? t('Open browser') : t('Open preview')}
            </Button>
          </div>
        )}
      </Card>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[90dvh] w-[calc(100%-2rem)] max-w-4xl overflow-auto sm:max-w-4xl">
          <DialogTitle className="pr-8">{title}</DialogTitle>
          <DialogDescription>
            {label}
            {url ? ` · ${url}` : ''}
          </DialogDescription>
          {picture && (
            <img
              className="max-h-[60dvh] w-full rounded-md bg-black object-contain"
              src={picture}
              alt={t('Browser view saved by this task')}
            />
          )}
          <p className="text-caption-1 text-muted-foreground">{t('This view was saved while the task ran.')}</p>
          <StepsChip items={items} />
          <Button
            variant="outline"
            onClick={() => {
              setOpen(false);
              onReply(title);
            }}
          >
            {t('Reply to this task')}
          </Button>
        </DialogContent>
      </Dialog>
    </>
  );
}
