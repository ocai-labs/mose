// Scheduled reminders and tasks as the conversation shows them: a reminder's card, and the header of a task's run
// (the run's prompt is not shown; the agent's answer follows it as ordinary messages). Then the right panel's
// Upcoming rows and the schedule dialog.
import type { ChatItem, RunStatus, ScheduleTiming, ScheduleView } from '@mose/protocol';
import { messageTimeLabel } from '@/lib/chat/message-time.ts';
import { clockTime, dayOffset, formatAt, wallClock } from '@/lib/format.ts';
import { t } from '@/lib/i18n.ts';

export type ReminderItem = Extract<ChatItem, { kind: 'reminder' }>;
export type RunItem = Extract<ChatItem, { kind: 'run' }>;

/** How a run ended, in a word or two for its badge. Read when drawn, so the page's language applies. */
export function runStatusLabel(status: RunStatus): string {
  switch (status) {
    case 'sent':
      return t('Sent');
    case 'done':
      return t('Done');
    case 'no_change':
      return t('No changes');
    case 'needs_user':
      return t('Needs you');
    case 'blocked':
      return t('Blocked');
    case 'failed':
      return t('Failed');
    case 'skipped':
      return t('Skipped');
  }
}

/** The badge's colour: good news, something for the user, a failure, or nothing to say. */
export type RunTone = 'success' | 'attention' | 'failure' | 'quiet';
export const runStatusTone = (status: RunStatus): RunTone =>
  status === 'done'
    ? 'success'
    : status === 'needs_user' || status === 'blocked'
      ? 'attention'
      : status === 'failed'
        ? 'failure'
        : 'quiet';

/** The run header's words: Scheduled · Watch domain prices · #3. */
export const runHeading = (run: Pick<RunItem, 'title' | 'n'>) =>
  t('Scheduled · {title} · #{n}', { title: run.title.replace(/\s+/g, ' ').trim(), n: run.n });

/** What else the header says about how the run came about: a missed time caught up late, or Run now. */
export function runMarks(run: Pick<RunItem, 'late' | 'manual'>): string[] {
  const marks: string[] = [];
  if (run.late) marks.push(t('Late'));
  if (run.manual) marks.push(t('Run manually'));
  return marks;
}

/** A reminder's message under its title, unless it only repeats the title. */
export function reminderText(item: Pick<ReminderItem, 'title' | 'text'>): string {
  const text = item.text.trim();
  return text.replace(/\s+/g, ' ') === item.title.replace(/\s+/g, ' ').trim() ? '' : text;
}

/**
 * The line under a reminder that went off after its time (the host was off): Sent late · was due 10:00, with the day
 * too when it was due on another day than it went off. Undefined for one on time, or without a valid slot.
 */
export function reminderLateLine(item: Pick<ReminderItem, 'at' | 'late' | 'slot'>, zone?: string): string | undefined {
  if (!item.late || !item.slot) return undefined;
  const slot = Date.parse(item.slot);
  if (!Number.isFinite(slot)) return undefined;
  const sent = Date.parse(item.at);
  const time =
    Number.isFinite(sent) && dayOffset(slot, zone, sent) === 0
      ? clockTime(slot, zone)
      : messageTimeLabel(item.slot, zone);
  return t('Sent late · was due {time}', { time });
}

// The right panel's Upcoming tab and its schedule dialog. A schedule's timing is worded here, in the page's language;
// the host's own English (`when`, `ends`) is shown only from a host that sends no `timing`.

/** Today 9:00 AM · Tomorrow 9:00 AM · Yesterday 9:30 PM · Dec 20 9:00 AM (with the year when it differs); clockTime's
 * hours, so Upcoming and Activity agree. */
export function whenLabel(iso: string, zone?: string, now = Date.now()): string {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return '';
  const time = clockTime(at, zone);
  const days = dayOffset(at, zone, now);
  if (days === 0) return t('Today {time}', { time });
  if (days === 1) return t('Tomorrow {time}', { time });
  if (days === -1) return t('Yesterday {time}', { time });
  const sameYear = formatAt(at, zone, { year: 'numeric' }) === formatAt(now, zone, { year: 'numeric' });
  const date = formatAt(at, zone, { month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) });
  return `${date} ${time}`;
}

/** Whether it runs once, at a time, rather than repeating. */
export const isOnce = (schedule: Pick<ScheduleView, 'timing'>): boolean => schedule.timing?.type === 'once';

/** Every 15 minutes · Every hour · Every 2 days. */
function everyLabel(minutes: number): string {
  if (minutes % 1440 === 0) {
    const count = minutes / 1440;
    return count === 1 ? t('Every day') : t('Every {count} days', { count });
  }
  if (minutes % 60 === 0) {
    const count = minutes / 60;
    return count === 1 ? t('Every hour') : t('Every {count} hours', { count });
  }
  return minutes === 1 ? t('Every minute') : t('Every {count} minutes', { count: minutes });
}

/** ISO weekdays 1 (Monday) … 7 (Sunday) by number; read when drawn, so the page's language applies. */
const weekday = (day: number): string =>
  [t('Mon'), t('Tue'), t('Wed'), t('Thu'), t('Fri'), t('Sat'), t('Sun')][day - 1] ?? '';

/** Every day 9:00 AM · Weekdays 9:00 AM · Weekends 9:00 AM · Every Mon, Wed 9:00 AM (每周一、三 09:00). */
function dailyLabel(time: string, days: readonly number[] = []): string {
  const at = wallClock(time);
  const set = [...new Set(days)].filter(day => day >= 1 && day <= 7).sort((a, b) => a - b);
  const listed = set.join();
  if (set.length === 0 || set.length === 7) return t('Every day {time}', { time: at });
  if (listed === '1,2,3,4,5') return t('Weekdays {time}', { time: at });
  if (listed === '6,7') return t('Weekends {time}', { time: at });
  const names = set.map(weekday).reduce((list, day) => t('{days}, {day}', { days: list, day }));
  return t('Every {days} {time}', { days: names, time: at });
}

/** When a timing runs, in the page's language; a one-off as whenLabel writes a time (Today 6:11 PM, 今天 18:11). */
export function timingLabel(timing: ScheduleTiming, zone?: string, now = Date.now()): string {
  switch (timing.type) {
    case 'once':
      return whenLabel(timing.at, zone, now);
    case 'interval':
      return everyLabel(timing.minutes);
    case 'daily':
      return dailyLabel(timing.time, timing.days);
  }
}

/** When it runs: from `timing`, else the host's words. */
export const scheduleWhen = (schedule: ScheduleView, zone?: string, now = Date.now()): string =>
  schedule.timing ? timingLabel(schedule.timing, zone, now) || schedule.when : schedule.when;

/** How it ends: Runs once · Until cancelled · Until Dec 20 11:59 PM · 2 of 5 runs; from `timing`, else the host's words. */
export function scheduleEnds(schedule: ScheduleView, zone?: string, now = Date.now()): string {
  if (!schedule.timing) return schedule.ends;
  if (schedule.timing.type === 'once') return t('Runs once');
  const { runCount: count, maxRuns: max } = schedule;
  const until = schedule.until ? whenLabel(schedule.until, zone, now) : '';
  const parts = [
    until ? t('Until {when}', { when: until }) : '',
    max ? (max === 1 ? t('{count} of {max} run', { count, max }) : t('{count} of {max} runs', { count, max })) : '',
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : t('Until cancelled');
}

/** The live ones (active or paused) by kind, in the host's order (soonest first), then the few most recently ended. */
export function groupSchedules(schedules: readonly ScheduleView[], ended = 5) {
  const live = schedules.filter(schedule => schedule.status === 'active' || schedule.status === 'paused');
  return {
    reminders: live.filter(schedule => schedule.kind === 'reminder'),
    tasks: live.filter(schedule => schedule.kind === 'task'),
    ended: schedules.filter(schedule => schedule.status === 'done' || schedule.status === 'cancelled').slice(0, ended),
  };
}

/** The one line under a row's title in Upcoming: what it is doing now, or when it runs. */
export function scheduleLine(schedule: ScheduleView, zone?: string, now = Date.now()): string {
  if (schedule.running) return t('Running…');
  if (schedule.status === 'paused') return t('Paused · {when}', { when: scheduleWhen(schedule, zone, now) });
  if (schedule.status === 'done' || schedule.status === 'cancelled') {
    const ended = schedule.status === 'done' ? t('Ended') : t('Cancelled');
    return schedule.lastRunAt
      ? `${ended} · ${t('Last {time}', { time: whenLabel(schedule.lastRunAt, zone, now) })}`
      : ended;
  }
  // A reminder, or a one-off that was put off (skipped, retried later), shows when it is due now.
  if ((schedule.kind === 'reminder' || isOnce(schedule)) && schedule.nextAt)
    return whenLabel(schedule.nextAt, zone, now);
  return scheduleWhen(schedule, zone, now);
}

/** The plan in full: when, when it ends, how often it ran (the ends already count runs against a limit, from timing). */
export function schedulePlan(schedule: ScheduleView, zone?: string, now = Date.now()): string {
  const { runCount: count, maxRuns: max } = schedule;
  let ran = '';
  if (max && !schedule.timing)
    ran = count === 1 ? t('Ran {count}/{max} time', { count, max }) : t('Ran {count}/{max} times', { count, max });
  else if (count && !max) ran = count === 1 ? t('Ran {count} time', { count }) : t('Ran {count} times', { count });
  return [scheduleWhen(schedule, zone, now), scheduleEnds(schedule, zone, now), ran].filter(Boolean).join(' · ');
}

export type ScheduleRun = NonNullable<ScheduleView['runs']>[number];

/** A run in the dialog: how it ended (In progress until then) and whether it came on schedule or from Run now. */
export const runLabel = (run: ScheduleRun): string =>
  `${run.status ? runStatusLabel(run.status) : t('In progress')} · ${run.manual ? t('Run manually') : t('On schedule')}`;
