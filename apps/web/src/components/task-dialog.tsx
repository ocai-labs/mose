// Activity's entry detail in a dialog. The `activity` list carries no detail: the dialog asks the host for the open
// entry's (activity.get) and asks again when its row changes (a note landing, a run replacing its turn's row). Until it
// comes the timeline says Loading…; an entry the host could not give (no longer kept, offline) is told without it, from
// its row alone, with no error of its own.
import { type ActivityDetail, type ActivityEntry, isMain } from '@mose/protocol';
import {
  Bell,
  Brain,
  CalendarClock,
  CircleCheck,
  CircleX,
  FileText,
  Globe,
  type LucideIcon,
  MessageCircleQuestion,
  Wrench,
} from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Spinner } from '@/components/ui/spinner';
import { activityLine, activityStatusLabel, activityTitle } from '@/lib/chat/activity.ts';
import { entryStatus, type TaskLine, taskLines } from '@/lib/chat/activity-detail.ts';
import { type StepItem, type StepStatus, stepsPicture, stepTitle } from '@/lib/chat/stream.ts';
import { useServices } from '@/lib/connection/context.ts';
import { t } from '@/lib/i18n.ts';
import { cn } from '@/lib/utils';
import { MarkdownContent } from './message-markdown';
import { StepDetail } from './steps';

const badgeTone: Record<StepStatus, string> = {
  running: 'bg-primary/15 text-primary',
  failed: 'bg-destructive/15 text-destructive',
  ok: 'bg-success/15 text-success',
};

/** How the entry ended in a word or two; one still going is In progress. */
const endLabel = (entry: ActivityEntry, status: StepStatus) =>
  status === 'running' ? t('In progress') : activityStatusLabel(entry.status);

/** What kind of work a line was, by its first step: the web, memory, a document, a schedule, a question… */
function stepIcon(step: StepItem | undefined): LucideIcon {
  const tool = step?.tool.replaceAll('.', '_') ?? '';
  if (tool.startsWith('browser_')) return Globe;
  if (tool.startsWith('memory_')) return Brain;
  if (tool.startsWith('doc_')) return FileText;
  if (tool.startsWith('schedule_')) return CalendarClock;
  if (tool.startsWith('reminder_')) return Bell;
  if (tool === 'ui_request' || tool === 'ui_request_input') return MessageCircleQuestion;
  return Wrench;
}
function LineIcon({ icon: Icon, status }: { icon: LucideIcon; status: StepStatus }) {
  if (status === 'running') return <Spinner className="text-primary" />;
  return <Icon className={status === 'failed' ? 'text-destructive' : 'text-muted-foreground'} />;
}
/** Done is a filled check, Not completed a filled cross. */
function EndIcon({ status }: { status: StepStatus }) {
  if (status === 'running') return <Spinner className="text-primary" />;
  return status === 'failed' ? (
    <CircleX className="fill-destructive text-background" />
  ) : (
    <CircleCheck className="fill-foreground text-background" />
  );
}

/** A timeline node: its icon on the line, then up to two lines of text (the full text is the detail's title).
 * A stroke joins this icon to the next, 6px clear of each: the 16px icon spans 10–26px of the row and the next
 * icon starts 14px past this row's end (gap 4 + 10), so the stroke runs from 32px to 8px past the end; Start's
 * 6px dot ends at 21px, so its stroke starts at 27px. */
function Node({
  icon,
  selected,
  onClick,
  children,
}: {
  icon: ReactNode;
  selected?: boolean;
  onClick?(): void;
  children: ReactNode;
}) {
  const body = (
    <>
      <span className="grid h-5 w-4 shrink-0 place-items-center [&_svg]:size-4">{icon}</span>
      <span className="line-clamp-2 min-w-0 flex-1 leading-5">{children}</span>
    </>
  );
  return (
    <li className="relative not-last:after:absolute not-last:after:top-8 not-last:after:-bottom-2 not-last:after:left-[19.5px] not-last:after:w-px not-last:after:bg-border first:after:top-[27px]">
      {onClick ? (
        <button
          type="button"
          onClick={onClick}
          className={cn(
            'flex w-full gap-3 rounded-xl px-3 py-2 text-left text-subheadline hover:bg-accent',
            selected && 'bg-accent',
          )}
        >
          {body}
        </button>
      ) : (
        <div className="flex gap-3 px-3 py-2 text-muted-foreground text-subheadline">{body}</div>
      )}
    </li>
  );
}
const title = 'text-title-3 font-semibold';

/** One timeline line: what happened in plain words, the page it ended on, and each step's detail folded away. */
function LineDetail({ line }: { line: TaskLine }) {
  const shot = stepsPicture(line.steps);
  const urls = [...new Set(line.steps.flatMap(step => (step.presentation?.url ? [step.presentation.url] : [])))];
  return (
    <>
      <h3 className={title}>{line.text}</h3>
      {urls.map(url => (
        <a
          key={url}
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className="truncate text-primary underline-offset-2 hover:underline"
        >
          {url}
        </a>
      ))}
      {shot && (
        <img
          className="block max-h-105 w-full rounded-lg border bg-black object-contain object-top"
          src={shot}
          alt={t('Browser view for this step')}
          loading="lazy"
        />
      )}
      <details className="text-caption-1 text-muted-foreground">
        <summary className="cursor-pointer py-1">{t('Technical details')}</summary>
        <div className="mt-2 flex flex-col gap-4">
          {line.steps.map(step => (
            <section key={step.id} className="flex flex-col gap-2">
              <h4 className="font-medium text-foreground">{stepTitle(step)}</h4>
              <StepDetail item={step} />
            </section>
          ))}
        </div>
      </details>
    </>
  );
}

/** The entry's account: the agent's answer, else the host's summary; and the way to its conversation. */
function Overview({
  entry,
  reply,
  status,
  onOpen,
}: {
  entry: ActivityEntry;
  reply: string | undefined;
  status: StepStatus;
  onOpen?: (() => void) | undefined;
}) {
  const fallback = status === 'running' ? t('In progress…') : t('No reply.');
  return (
    <>
      <h3 className={title}>{t('Overview')}</h3>
      {reply ? <MarkdownContent text={reply} /> : <p className="leading-relaxed">{entry.summary.trim() || fallback}</p>}
      {onOpen && (
        <Button variant="outline" size="sm" className="w-fit rounded-full" onClick={onOpen}>
          {isMain(entry.conversation) ? t('Open main chat') : t('Open its side chat')}
        </Button>
      )}
    </>
  );
}

interface TaskDialogProps {
  entry: ActivityEntry | null;
  onClose(): void;
  /** Opens the entry's conversation; absent when it is gone. */
  onOpen?: (() => void) | undefined;
}

/** The open entry's detail, asked of the host when the dialog opens for it and again when its row changes; undefined
 * until it comes. One the host could not give is empty (the entry is told from its row), or the last one it gave. */
export function useEntryDetail(entry: ActivityEntry | null): ActivityDetail | undefined {
  const feed = useServices().session.domains.feed;
  const [had, setHad] = useState<{ id: string; detail: ActivityDetail }>();
  const id = entry?.id;
  // What a changed row looks like from here (its note's title and summary are its own; a run's row has a new time).
  const revision = entry && [entry.at, entry.kind, entry.status, entry.title, entry.summary].join('\n');
  // biome-ignore lint/correctness/useExhaustiveDependencies: revision is the trigger to ask again, not a value the effect reads
  useEffect(() => {
    if (id === undefined) return;
    let live = true;
    feed.detail(id).then(
      detail => {
        if (live) setHad({ id, detail });
      },
      () => {
        if (live) setHad(previous => (previous?.id === id ? previous : { id, detail: {} }));
      },
    );
    return () => {
      live = false;
    };
  }, [feed, id, revision]);
  return had && had.id === id ? had.detail : undefined;
}

/** Activity's entry detail in a dialog; it mounts fresh for each entry, on its overview. */
export function TaskDialog({ entry, onClose, onOpen }: TaskDialogProps) {
  const detail = useEntryDetail(entry);
  return (
    <Dialog open={entry !== null} onOpenChange={open => !open && onClose()}>
      {entry && (
        <DialogContent className="flex h-[min(720px,90dvh)] flex-col gap-0 overflow-hidden p-0 sm:max-w-4xl">
          <TaskDetail key={entry.id} entry={entry} detail={detail} onOpen={onOpen} />
        </DialogContent>
      )}
    </Dialog>
  );
}

/** The detail: status and title, a timeline of what was done (Start → lines → how it ended), and the selected node's
 * account on the right; each step's own detail waits under Technical details. detail: undefined while it comes. */
export function TaskDetail({
  entry,
  detail,
  onOpen,
}: {
  entry: ActivityEntry;
  detail: ActivityDetail | undefined;
  onOpen?: (() => void) | undefined;
}) {
  const [selected, setSelected] = useState<string>();
  const lines = detail ? taskLines(detail) : [];
  const line = lines.find(item => item.id === selected);
  const status = entryStatus(entry, detail);
  const request = detail?.request;
  return (
    <>
      <DialogHeader className="border-b p-5 pr-12">
        <Badge className={cn('mb-1 w-fit', badgeTone[status])}>{endLabel(entry, status)}</Badge>
        <DialogTitle className="line-clamp-2 text-body">{activityTitle(entry)}</DialogTitle>
        {/* The user's own request under the title the host wrote; without one, only for readers. */}
        <DialogDescription className={cn('line-clamp-1', !request && 'sr-only')}>
          {request ?? activityLine(entry)}
        </DialogDescription>
      </DialogHeader>
      <div className="flex min-h-0 flex-1 max-sm:flex-col">
        <ScrollArea className="w-72 shrink-0 border-r bg-muted/30 max-sm:h-48 max-sm:w-full max-sm:border-r-0 max-sm:border-b">
          {/* px-2 + the row's px-3 puts the icons' left edge on the header's 20px. */}
          <nav aria-label={t('Task timeline')} className="px-2 py-3">
            <ol className="flex flex-col gap-1">
              <Node icon={<span className="size-1.5 rounded-full bg-muted-foreground" />}>{t('Start')}</Node>
              {!detail && <Node icon={<Spinner className="text-muted-foreground" />}>{t('Loading…')}</Node>}
              {lines.map(item => (
                <Node
                  key={item.id}
                  icon={<LineIcon icon={stepIcon(item.steps[0])} status={item.status} />}
                  selected={line?.id === item.id}
                  onClick={() => setSelected(item.id)}
                >
                  {item.text}
                </Node>
              ))}
              <Node icon={<EndIcon status={status} />} selected={!line} onClick={() => setSelected(undefined)}>
                {endLabel(entry, status)}
              </Node>
            </ol>
          </nav>
        </ScrollArea>
        <ScrollArea className="min-w-0 flex-1">
          <div className="flex flex-col gap-4 p-5 text-subheadline">
            {line ? (
              <LineDetail line={line} />
            ) : (
              <Overview entry={entry} reply={detail?.reply} status={status} onOpen={onOpen} />
            )}
          </div>
        </ScrollArea>
      </div>
    </>
  );
}
