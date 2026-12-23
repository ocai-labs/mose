// When a schedule runs: the model's timing input checked and normalized (parseWhen), the
// next slot after a moment (nextSlot), the human text the page and the tool results show, and the timing as data for
// pages to word in their own language (scheduleTiming). Local times are wall times in the schedule's zone; nothing
// here reads the clock unless a `now` is left to its default.
import type { ScheduleTiming } from '@mose/protocol';
import { addDays, isoWeekday, localDate, localStamp, localTime, zonedInstant } from '../shared/time.ts';
import type { Schedule, ScheduleWhen } from './types.ts';

/** A schedule's timing as a tool call gives it: exactly one of at, everyMinutes or daily (days only with daily). */
export interface WhenInput {
  /** Once, at local 'YYYY-MM-DD HH:MM'. */
  at?: string;
  everyMinutes?: number;
  /** Every day at local 'HH:MM'. */
  daily?: string;
  /** With daily: the ISO weekdays it runs on (1 = Monday … 7 = Sunday). */
  days?: number[];
}

/**
 * What the page shows when the user's own action (Run now, pause, resume, cancel) is refused: fixed English the page
 * translates. The model gets ScheduleError's own message instead.
 */
export const USER_REFUSALS = {
  running: 'It is already running.',
  busy: 'It cannot run right now; try again in a moment.',
  noModel: 'No model is set up.',
  gone: 'This schedule no longer exists.',
  ended: 'This schedule has ended.',
} as const;
export type Refusal = keyof typeof USER_REFUSALS;

/**
 * A schedule input or action the host refuses; the message is written for the model to act on or relay. refusal: what
 * the page shows for it (absent: input only a tool gives, or no more runs: 'ended').
 */
export class ScheduleError extends Error {
  override name = 'ScheduleError';
  readonly refusal: Refusal | undefined;

  constructor(message: string, refusal?: Refusal) {
    super(message);
    this.refusal = refusal;
  }
}

/** The page's text for a refused action of the user's. */
export const userRefusal = (error: ScheduleError): string => USER_REFUSALS[error.refusal ?? 'ended'];

export const MIN_INTERVAL_MINUTES = 15;
/** Longer cadences are daily schedules on chosen weekdays. */
export const MAX_INTERVAL_MINUTES = 7 * 1440;
/** A once schedule is at most this far ahead. */
export const MAX_AHEAD_MS = 366 * 86_400_000;

const LOCAL = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?$/;
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** Absent: undefined or null (models often send null for "not set"). */
const given = <T>(value: T | null | undefined): value is T => value !== undefined && value !== null;

/**
 * A local 'YYYY-MM-DD HH:MM' (a bare date is 00:00, or 23:59 with endOfDay) in `zone`: its normalized text and
 * instant. Throws ScheduleError.
 */
export function parseLocal(value: unknown, zone: string, endOfDay = false): { text: string; at: number } {
  const match = typeof value === 'string' ? LOCAL.exec(value.trim()) : null;
  if (!match) throw new ScheduleError("Times use 'YYYY-MM-DD HH:MM' in the user's local time");
  const [, y, m, d, hh = endOfDay ? '23' : '00', mm = endOfDay ? '59' : '00'] = match;
  const date = `${y}-${m}-${d}`;
  const time = `${hh}:${mm}`;
  const day = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== date || !TIME.test(time))
    throw new ScheduleError(`Invalid date or time: ${date} ${time}`);
  return { text: `${date} ${time}`, at: zonedInstant(date, time, zone) };
}

/** Checks a tool call's timing and returns it normalized. Throws ScheduleError (the message is for the model). */
export function parseWhen(
  input: WhenInput,
  zone: string,
  now: number,
  o: { minIntervalMinutes?: number } = {},
): ScheduleWhen {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new ScheduleError('Missing when: give one of at, everyMinutes or daily');
  const kinds = (['at', 'everyMinutes', 'daily'] as const).filter(key => given(input[key]));
  if (kinds.length !== 1)
    throw new ScheduleError(
      kinds.length
        ? `when takes only one of at, everyMinutes or daily (got ${kinds.join(' and ')})`
        : 'Missing when: give one of at, everyMinutes or daily',
    );
  if (given(input.days) && kinds[0] !== 'daily') throw new ScheduleError('days only goes with daily');
  if (kinds[0] === 'at') return parseOnce(input.at, zone, now);
  if (kinds[0] === 'everyMinutes')
    return parseInterval(input.everyMinutes, o.minIntervalMinutes ?? MIN_INTERVAL_MINUTES);
  return parseDaily(input.daily, input.days);
}

function parseOnce(value: unknown, zone: string, now: number): ScheduleWhen {
  const at = parseLocal(value, zone);
  if (at.at <= now)
    throw new ScheduleError(`${at.text} is in the past (the user's local time is now ${localStamp(now, zone)})`);
  if (at.at > now + MAX_AHEAD_MS) throw new ScheduleError('A one-time schedule must be within a year');
  return { type: 'once', at: at.text };
}

function parseInterval(minutes: unknown, min: number): ScheduleWhen {
  if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < min)
    throw new ScheduleError(`everyMinutes must be a whole number of at least ${min}`);
  if (minutes > MAX_INTERVAL_MINUTES)
    throw new ScheduleError('everyMinutes cannot exceed 7 days (10080); use daily with days for longer cycles');
  return { type: 'interval', minutes };
}

function parseDaily(value: unknown, days: unknown): ScheduleWhen {
  const time = typeof value === 'string' ? value.trim() : '';
  if (!TIME.test(time)) throw new ScheduleError("daily takes the local time as 'HH:MM' (24-hour)");
  if (!given(days)) return { type: 'daily', time };
  if (!Array.isArray(days) || !days.length || !days.every(day => Number.isInteger(day) && day >= 1 && day <= 7))
    throw new ScheduleError('days must be a list of weekdays 1–7 (1 = Monday, 7 = Sunday)');
  const unique = [...new Set(days as number[])].sort((a, b) => a - b);
  return unique.length === 7 ? { type: 'daily', time } : { type: 'daily', time, days: unique };
}

/**
 * The first slot strictly after `after` (epoch ms), or undefined when there is none. once: its instant, if it is
 * after `after`; interval: every `minutes` from createdAt (missed slots do not shift the cadence); daily: the time on
 * the next allowed weekday, in the schedule's zone (so 09:00 stays 09:00 across a DST change). Ends (until, maxRuns,
 * a once that already ran) are the scheduler's.
 */
export function nextSlot(s: Pick<Schedule, 'when' | 'createdAt' | 'zone'>, after: number): number | undefined {
  const { when } = s;
  if (when.type === 'once') {
    const at = parseLocal(when.at, s.zone).at;
    return at > after ? at : undefined;
  }
  if (when.type === 'interval') {
    const step = when.minutes * 60_000;
    const base = Date.parse(s.createdAt);
    return base > after ? base + step : base + (Math.floor((after - base) / step) + 1) * step;
  }
  const today = localDate(after, s.zone);
  for (let day = 0; day <= 8; day++) {
    const date = addDays(today, day);
    if (when.days?.length && !when.days.includes(isoWeekday(date))) continue;
    const at = zonedInstant(date, when.time, s.zone);
    if (at > after) return at;
  }
  return undefined;
}

/** Runs a day on average: an interval's 1440 / minutes, a daily's share of the week; 0 for a once (it runs one time). */
export function runsPerDay(when: ScheduleWhen): number {
  if (when.type === 'once') return 0;
  if (when.type === 'interval') return 1440 / when.minutes;
  return when.days?.length ? when.days.length / 7 : 1;
}

const WEEKDAYS = ['', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** 'Dec 8 09:00' from a local 'YYYY-MM-DD HH:MM'; the year is added when it is not the current one. */
function dateLabel(local: string, currentYear: string): string {
  const year = local.slice(0, 4) === currentYear ? '' : `, ${local.slice(0, 4)}`;
  return `${MONTHS[Number(local.slice(5, 7)) - 1]} ${Number(local.slice(8, 10))}${year} ${local.slice(11, 16)}`;
}

/** An instant as the user reads it in `zone`: 'Dec 8 09:00' (with the year when it is not this year). */
export function localLabel(at: number | string, zone: string, now = Date.now()): string {
  const ms = typeof at === 'number' ? at : Date.parse(at);
  return dateLabel(`${localDate(ms, zone)} ${localTime(ms, zone)}`, localDate(now, zone).slice(0, 4));
}

/** 'Every 2 hours', 'Weekdays 09:00', 'Every Monday, Wednesday 07:30', 'Dec 8 09:00': in the schedule's zone. */
export function describeWhen(when: ScheduleWhen, zone: string, now = Date.now()): string {
  if (when.type === 'interval') {
    const m = when.minutes;
    const [count, unit] = m % 1440 === 0 ? [m / 1440, 'day'] : m % 60 === 0 ? [m / 60, 'hour'] : [m, 'minute'];
    return count === 1 ? `Every ${unit}` : `Every ${count} ${unit}s`;
  }
  if (when.type === 'once') return dateLabel(when.at, localDate(now, zone).slice(0, 4));
  return `${daysLabel(when.days ?? [])} ${when.time}`;
}

/** The timing for pages to word themselves: a once as its ISO instant (from its local time in `zone`), else as stored. */
export function scheduleTiming(when: ScheduleWhen, zone: string): ScheduleTiming | undefined {
  if (when.type === 'interval') return { type: 'interval', minutes: when.minutes };
  if (when.type === 'daily') return { type: 'daily', time: when.time, ...(when.days ? { days: [...when.days] } : {}) };
  try {
    return { type: 'once', at: new Date(parseLocal(when.at, zone).at).toISOString() };
  } catch {
    // A stored time that no longer parses: the page falls back to `when`, and the list still goes out.
    return undefined;
  }
}

function daysLabel(days: number[]): string {
  if (!days.length || days.length === 7) return 'Every day';
  if (days.join() === '1,2,3,4,5') return 'Weekdays';
  if (days.join() === '6,7') return 'Weekends';
  return `Every ${days.map(day => WEEKDAYS[day]).join(', ')}`;
}

/** How a schedule ends: 'Until Dec 20 23:59, 2 of 5 runs', 'Until cancelled', 'Runs once'. */
export function describeEnds(
  s: Pick<Schedule, 'until' | 'maxRuns' | 'runCount' | 'when'>,
  zone: string,
  now = Date.now(),
): string {
  if (s.when.type === 'once') return 'Runs once';
  const parts = [
    s.until ? `Until ${localLabel(s.until, zone, now)}` : '',
    s.maxRuns ? `${s.runCount} of ${s.maxRuns} ${s.maxRuns === 1 ? 'run' : 'runs'}` : '',
  ].filter(Boolean);
  return parts.length ? parts.join(', ') : 'Until cancelled';
}

/** The instant a local until ('YYYY-MM-DD' is the end of that day) means, checked against now. */
export function parseUntil(value: unknown, zone: string, now: number): number {
  const until = parseLocal(value, zone, true);
  if (until.at <= now)
    throw new ScheduleError(
      `until ${until.text} is in the past (the user's local time is now ${localStamp(now, zone)})`,
    );
  return until.at;
}
