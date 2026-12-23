import type { ReviewState, ScheduleView } from '@mose/protocol';
import { Bell, BellOff, BellRing, CalendarClock, Moon, Sunrise } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Item, ItemContent, ItemDescription, ItemMedia, ItemTitle } from '@/components/ui/item';
import { Spinner } from '@/components/ui/spinner';
import { useNow } from '@/hooks/use-now.ts';
import { groupSchedules, scheduleLine, whenLabel } from '@/lib/chat/schedule.ts';
import { useAppState } from '@/lib/connection/context.ts';
import { type DesktopState, desktopState, enableDesktop } from '@/lib/desktop-notices.ts';
import { t } from '@/lib/i18n.ts';
import { cn } from '@/lib/utils';
import { HeartbeatDialog } from './heartbeat-dialog.tsx';
import {
  EmptyHint,
  PANEL_BUTTON_ROW,
  PANEL_ICON,
  PANEL_NOTE,
  PANEL_ROW,
  PANEL_SECTION,
  PANEL_TEXT,
  PANEL_TITLE,
  PanelHeading,
} from './layout.tsx';
import { ScheduleDialog } from './schedule-dialog.tsx';

/** Reminders and scheduled tasks in every chat, the morning review, and the few that ended; a row opens its dialog. */
export function Upcoming({ onOpen }: { onOpen(conversation: string): void }) {
  const schedules = useAppState(state => state.schedules);
  const review = useAppState(state => state.review);
  const heartbeat = useAppState(state => state.heartbeat);
  const [openId, setOpenId] = useState<string>();
  const [reviewOpen, setReviewOpen] = useState(false);
  // Drawn again every minute, and with the time of each drawing: a review that just became due (the host's activity
  // message) reads as due at once.
  useNow();
  const now = Date.now();
  return (
    <>
      <UpcomingList
        schedules={schedules}
        review={review}
        paused={heartbeat?.status === 'paused'}
        onSelect={setOpenId}
        onSelectReview={heartbeat ? () => setReviewOpen(true) : undefined}
        now={now}
      />
      <DesktopNotifications />
      <ScheduleDialog
        schedule={schedules.find(schedule => schedule.id === openId)}
        onClose={() => setOpenId(undefined)}
        onOpen={onOpen}
      />
      <HeartbeatDialog heartbeat={heartbeat} open={reviewOpen} onClose={() => setReviewOpen(false)} onOpen={onOpen} />
    </>
  );
}

interface UpcomingListProps {
  schedules: readonly ScheduleView[];
  review: ReviewState | undefined;
  /** The review is paused (heartbeat): it says so instead of when it runs next. */
  paused?: boolean;
  onSelect(id: string): void;
  /** Opens the review's dialog (Run now, Pause, Resume); absent while the host has not sent it. */
  onSelectReview?: (() => void) | undefined;
  zone?: string | undefined;
  now?: number;
}

export function UpcomingList(props: UpcomingListProps) {
  const { schedules, review, paused = false, onSelect, onSelectReview, zone, now = Date.now() } = props;
  const { reminders, tasks, ended } = groupSchedules(schedules);
  let emptyHint: string | undefined;
  if (schedules.length === 0)
    emptyHint = t('Nothing scheduled. Ask the agent to check something daily or remind you at a time.');
  else if (reminders.length === 0 && tasks.length === 0) emptyHint = t('Nothing active right now.');
  const row = (schedule: ScheduleView) => (
    <ScheduleRow key={schedule.id} schedule={schedule} line={scheduleLine(schedule, zone, now)} onSelect={onSelect} />
  );
  return (
    <>
      {reminders.length > 0 && (
        <section className={PANEL_SECTION}>
          <PanelHeading>{t('Reminders')}</PanelHeading>
          {reminders.map(row)}
        </section>
      )}
      {(tasks.length > 0 || review) && (
        <section className={PANEL_SECTION}>
          <PanelHeading>{t('Scheduled tasks')}</PanelHeading>
          {review && <ReviewRow review={review} paused={paused} zone={zone} now={now} onSelect={onSelectReview} />}
          {tasks.map(row)}
        </section>
      )}
      {emptyHint && <EmptyHint>{emptyHint}</EmptyHint>}
      {ended.length > 0 && (
        <section className={PANEL_SECTION}>
          <PanelHeading>{t('Ended')}</PanelHeading>
          {ended.map(row)}
        </section>
      )}
    </>
  );
}

const KIND_ICON: Record<ScheduleView['kind'], ReactNode> = {
  reminder: <Bell />,
  task: <CalendarClock />,
};

interface ScheduleRowProps {
  schedule: ScheduleView;
  line: string;
  onSelect(id: string): void;
}

/** Icon (a spinner while it runs), title and one line; it opens the schedule's dialog. */
function ScheduleRow({ schedule, line, onSelect }: ScheduleRowProps) {
  const inactive = schedule.status !== 'active';
  return (
    <Item
      size="xs"
      className={cn(PANEL_ROW, PANEL_BUTTON_ROW, inactive && 'opacity-70')}
      render={<button type="button" onClick={() => onSelect(schedule.id)} />}
    >
      <ItemMedia className={PANEL_ICON}>
        {schedule.running ? <Spinner className="size-4.5 text-primary" /> : KIND_ICON[schedule.kind]}
      </ItemMedia>
      <ItemContent className={PANEL_TEXT}>
        <ItemTitle className={PANEL_TITLE}>{schedule.title}</ItemTitle>
        <ItemDescription className={PANEL_NOTE}>{line}</ItemDescription>
      </ItemContent>
    </Item>
  );
}

/** Its time has come (the host keeps nextAt at the window's start until it has run) and it waits for the main chat. */
export const reviewDue = (review: ReviewState, now = Date.now()) =>
  !review.running && review.nextAt !== undefined && Date.parse(review.nextAt) <= now;

/**
 * The line under the morning review: Running… while it runs; else due and waiting for the main chat, or quiet hours
 * and when it runs next; then how many entries wait for it.
 */
export function reviewLine(review: ReviewState, zone?: string, now = Date.now(), paused = false): string {
  if (review.running) return t('Running…');
  const parts: string[] = [];
  if (paused) parts.push(t('Paused'));
  else if (reviewDue(review, now)) parts.push(t('Due · waiting for the main chat'));
  else {
    if (review.quiet) parts.push(t('Quiet hours'));
    parts.push(review.nextAt ? t('Next {time}', { time: whenLabel(review.nextAt, zone, now) }) : t('Not scheduled'));
  }
  if (review.pending === 1) parts.push(t('{count} item waiting', { count: 1 }));
  else if (review.pending > 1) parts.push(t('{count} items waiting', { count: review.pending }));
  return parts.join(' · ');
}

/**
 * The main chat's morning review: every day at the start of the hours it may write; a spinner while it runs, a moon
 * while it is quiet. It opens its dialog (Run now, Pause, Resume) once the host has sent the review's schedule.
 */
function ReviewRow({
  review,
  paused,
  zone,
  now,
  onSelect,
}: {
  review: ReviewState;
  paused: boolean;
  zone?: string | undefined;
  now: number;
  onSelect?: (() => void) | undefined;
}) {
  const quiet = review.quiet && !review.running && !paused && !reviewDue(review, now);
  let icon = <Sunrise />;
  if (review.running) icon = <Spinner className="size-4.5 text-primary" />;
  else if (quiet) icon = <Moon aria-label={t('Quiet hours')} />;
  return (
    <Item
      size="xs"
      className={cn(PANEL_ROW, onSelect && PANEL_BUTTON_ROW, paused && 'opacity-70')}
      render={onSelect ? <button type="button" onClick={onSelect} /> : undefined}
    >
      <ItemMedia className={PANEL_ICON}>{icon}</ItemMedia>
      <ItemContent className={PANEL_TEXT}>
        <ItemTitle className={PANEL_TITLE}>{t('Morning review')}</ItemTitle>
        <ItemDescription className={cn(PANEL_NOTE, quiet && 'text-primary')}>
          {reviewLine(review, zone, now, paused)}
        </ItemDescription>
      </ItemContent>
    </Item>
  );
}

/** Desktop notifications are turned on only from this button (desktop-notices.ts), never on their own. */
function DesktopNotifications() {
  const [state, setState] = useState(() => desktopState());
  return <DesktopNoticesButton state={state} onEnable={() => void enableDesktop().then(setState)} />;
}

/** The button while they are not on; once the browser blocks them, a line saying where to allow them instead. */
export function DesktopNoticesButton({ state, onEnable }: { state: DesktopState; onEnable(): void }) {
  if (state === 'blocked')
    return (
      <p className="flex items-center gap-2 text-footnote text-muted-foreground">
        <BellOff className="size-4 shrink-0" />
        {t('Desktop notifications are blocked in the browser settings.')}
      </p>
    );
  if (state !== 'ask') return null;
  return (
    <Button variant="secondary" size="sm" className="w-fit rounded-full" onClick={onEnable}>
      <BellRing />
      {t('Send desktop notifications when due')}
    </Button>
  );
}
