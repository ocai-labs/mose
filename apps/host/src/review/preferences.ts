// PROACTIVE_PREFERENCES.md: a file in the memory root that the
// user owns, changed only by preferences_update with the user's own words (review/tools.ts).
//
// - Tell me about / Never tell me about / How go into the review's input (proactivePromptBlock): the model decides
//   what is worth saying and how to word it.
// - When lists the windows in which the agent may reach out (user-local wall time, DST-aware; default 07:00–21:30);
//   everything else is quiet hours, enforced by the host (isQuiet, nextAllowed): the morning review runs at the start
//   of the day's first window and never in quiet hours. A reminder the user set for a time is not held.
import {
  takeZhDays,
  ZH_OFF,
  ZH_RANGE_WORDS,
  ZH_SECTIONS,
  ZH_TIME,
  ZH_TIME_HINT,
  zhMinutes,
} from '../shared/chinese-input.ts';
import { addDays, isoWeekday, localDate, localTime, zonedInstant } from '../shared/time.ts';

export const PREFERENCES_FILE = 'PROACTIVE_PREFERENCES.md';
export const PROACTIVE_TEMPLATE = `# PROACTIVE_PREFERENCES — Proactive message preferences

<!-- About this file: The agent follows these preferences when it reaches out on its own: the morning review in the main chat, which goes over what happened in your topics and your HEARTBEAT.md checklist. Ask the agent to change this file, or edit it yourself; comments do not count. -->

## Tell me about
<!-- Things you want the agent to mention without asking, e.g. a watched item's price drop or a delivery status change. -->

## Never tell me about
<!-- Topics not to bring up on its own, even when they change. -->

## When
<!-- One allowed contact window per line, in local time. Optional weekdays may precede it, e.g. “Saturday Sunday 10:00–22:00”, “weekdays 08:00–22:00”, “Sunday off”. The morning review runs at the start of each day's first window, and never outside the windows; a day marked off has no review. Reminders set for a time still arrive on time. If no valid window is specified, 07:00–21:30 is used. -->
- 07:00–21:30

## How
<!-- Format examples: “one or two sentences, conclusion first”, “include links”. -->
Be concise and lead with the conclusion; link the topic where the details are.
`;

/** Minutes after local midnight. `end` ≤ `start` runs past midnight; `days` (ISO, 1 = Monday) name the start day. */
export interface AllowedWindow {
  start: number;
  end: number;
  days?: number[];
}
export interface ProactivePreferences {
  tellMe: string;
  neverTell: string;
  how: string;
  /** The When section as written (comments removed). */
  when: string;
  windows: AllowedWindow[];
  /** Days a line marks as entirely quiet ("Sunday off"). */
  offDays: number[];
  /** The default window is in use (no When section, or nothing in it could be read). */
  defaulted: boolean;
  /** Lines that could not be read, and why the default is in use; for the host log and preferences_update. */
  problems: string[];
}
export const DEFAULT_WINDOW: AllowedWindow = { start: 7 * 60, end: 21 * 60 + 30 };
const DEFAULT_TEXT = '07:00–21:30';
const ALL_DAYS = [1, 2, 3, 4, 5, 6, 7];
const LIST_MARK = /^[-*+]\s+(?:\[[ xX]\]\s*)?|^\d+[.)]\s+/u;

const stripComments = (text: string) => text.replace(/<!--[\s\S]*?(?:-->|$)/gu, '');
type Section = 'tellMe' | 'neverTell' | 'when' | 'how';
const sectionOf = (heading: string): Section | undefined => {
  const h = heading.toLowerCase();
  if (/never\s*tell/u.test(h) || ZH_SECTIONS.neverTell.test(h)) return 'neverTell';
  if (/tell\s*me/u.test(h) || ZH_SECTIONS.tellMe.test(h)) return 'tellMe';
  if (/\bwhen\b/u.test(h) || ZH_SECTIONS.when.test(h)) return 'when';
  if (/\bhow\b/u.test(h) || ZH_SECTIONS.how.test(h)) return 'how';
  return undefined;
};

/** The four sections of PROACTIVE_PREFERENCES.md (## headings, English or Chinese), comments removed. */
export function parseProactivePreferences(markdown: string): ProactivePreferences {
  const sections: Record<Section, string[]> = { tellMe: [], neverTell: [], when: [], how: [] };
  let current: Section | undefined;
  let sawWhen = false;
  for (const line of stripComments(markdown).split(/\r?\n/u)) {
    const heading = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/u.exec(line);
    if (heading) {
      current = heading[1]!.length >= 2 ? sectionOf(heading[2]!) : undefined;
      if (current === 'when') sawWhen = true;
      continue;
    }
    if (current && line.trim()) sections[current].push(line.trim());
  }
  const when = parseWhenSection(sections.when);
  if (!sawWhen) when.problems.push('No When section');
  const text = (lines: string[]) => lines.join('\n');
  return {
    tellMe: text(sections.tellMe),
    neverTell: text(sections.neverTell),
    how: text(sections.how),
    when: text(sections.when),
    ...when,
  };
}

// 09:00, or the Chinese forms (chinese-input.ts). Groups: hour, minute after a colon, Chinese minute.
const RANGE = new RegExp(`${ZH_TIME}\\s*(?:-|–|—|~|${ZH_RANGE_WORDS}|to|until)\\s*${ZH_TIME}`, 'giu');
const EN_DAY: Record<string, number> = { mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, sun: 7 };
const isOff = (line: string) => /\b(?:off|none)\b/iu.test(line) || ZH_OFF.test(line);

function minutes(hour: string, minute: string | undefined, zh: string | undefined): number | undefined {
  const h = Number(hour);
  const m = minute !== undefined ? Number(minute) : zh ? zhMinutes(zh) : 0;
  if (!Number.isInteger(h) || !Number.isInteger(m) || m > 59 || h > 24 || (h === 24 && m)) return undefined;
  return h * 60 + m;
}
const span = (from: number, to: number) => {
  const days: number[] = [];
  for (let d = from; ; d = (d % 7) + 1) {
    days.push(d);
    if (d === to || days.length > 7) return days;
  }
};
const EN = String.raw`(mon(?:day)?|tues?(?:day)?|wed(?:nesday)?|thu(?:rs)?(?:day)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)s?\.?`;
const en = (name: string) => EN_DAY[name.slice(0, 3).toLowerCase()]!;

/** Weekdays a line names: weekdays · weekends · daily · Mon-Fri · Sat, and the Chinese forms. undefined when none. */
export function parseDays(line: string): number[] | undefined {
  const days = new Set<number>();
  let text = takeZhDays(line, day => days.add(day), span);
  const take = (pattern: RegExp, fn: (groups: string[]) => number[]) => {
    text = text.replace(pattern, (...match: string[]) => {
      for (const day of fn(match)) days.add(day);
      return ' ';
    });
  };
  take(/weekdays?/giu, () => [1, 2, 3, 4, 5]);
  take(/weekends?/giu, () => [6, 7]);
  take(/daily|every\s*day/giu, () => ALL_DAYS);
  take(new RegExp(String.raw`\b${EN}\s*(?:-|–|to)\s*${EN}(?![a-z])`, 'giu'), m => span(en(m[1]!), en(m[2]!)));
  take(new RegExp(String.raw`\b${EN}(?![a-z])`, 'giu'), m => [en(m[1]!)]);
  return days.size ? [...days].sort() : undefined;
}

const looksLikeTime = (line: string) => /\d{1,2}:\d{0,2}/u.test(line) || ZH_TIME_HINT.test(line);

/** One When line: its windows (with the weekdays it names), the days it marks off, or a problem. */
function readWhenLine(raw: string, out: { windows: AllowedWindow[]; offDays: Set<number>; problems: string[] }) {
  const line = raw.replace(LIST_MARK, '');
  const ranges = [...line.matchAll(RANGE)];
  const days = parseDays(line.replace(RANGE, ' '));
  if (!ranges.length) {
    const off = days && isOff(line) ? days : [];
    for (const day of off) out.offDays.add(day);
    if (!off.length && looksLikeTime(line)) out.problems.push(`Unrecognized time window: ${raw.slice(0, 80)}`);
    return;
  }
  const named = days && days.length < 7 ? { days } : {};
  for (const match of ranges) {
    const window = rangeWindow(match);
    if (window) out.windows.push({ ...window, ...named });
    else out.problems.push(`Invalid time window: ${match[0]}`);
  }
}

/** A matched range as a window (an end of 00:00 is midnight); undefined when it is not a valid one. */
function rangeWindow(match: RegExpMatchArray): AllowedWindow | undefined {
  const start = minutes(match[1]!, match[2], match[3]);
  const end = minutes(match[4]!, match[5], match[6]);
  if (start === undefined || end === undefined || start >= 1440 || start === end) return undefined;
  return { start, end: end === 0 ? 1440 : end };
}

/** When-section lines → allowed windows; no readable window (or every day quiet) falls back to 07:00–21:30. */
export function parseWhenSection(
  lines: string[],
): Pick<ProactivePreferences, 'windows' | 'offDays' | 'defaulted' | 'problems'> {
  const windows: AllowedWindow[] = [];
  const offDays = new Set<number>();
  const problems: string[] = [];
  for (const raw of lines) readWhenLine(raw, { windows, offDays, problems });
  const prefs = { windows, offDays: [...offDays].sort(), defaulted: false, problems };
  const fallback =
    !windows.length && !offDays.size
      ? `No valid time window; using default ${DEFAULT_TEXT}`
      : ALL_DAYS.every(day => !windowsFor(prefs, day).length)
        ? `All days are quiet; using default ${DEFAULT_TEXT}`
        : undefined;
  if (fallback) {
    problems.push(fallback);
    return { windows: [DEFAULT_WINDOW], offDays: [], defaulted: true, problems };
  }
  return prefs;
}

type Windows = Pick<ProactivePreferences, 'windows' | 'offDays'>;

/** A day's windows: lines naming that weekday (or marking it quiet) win over lines without days; with neither, the
 * default. Empty: the day is off. */
export function windowsFor(prefs: Windows, weekday: number): AllowedWindow[] {
  const specific = prefs.windows.filter(window => window.days?.includes(weekday));
  if (specific.length || prefs.offDays.includes(weekday)) return specific;
  const general = prefs.windows.filter(window => !window.days);
  if (general.length) return general;
  return [DEFAULT_WINDOW];
}

export const defaultProactivePreferences = (): ProactivePreferences => ({
  tellMe: '',
  neverTell: '',
  how: '',
  when: '',
  windows: [DEFAULT_WINDOW],
  offDays: [],
  defaulted: true,
  problems: [],
});

const logged = new WeakMap<object, string>();
/**
 * Reads PROACTIVE_PREFERENCES.md from the memory store (anything with read(path)); a missing store or an empty file
 * gives the defaults. Problems are logged once per distinct set, not on every read.
 */
export function loadProactivePreferences(
  store: { read(path: string): string } | undefined,
  log?: (line: string) => void,
): ProactivePreferences {
  if (!store) return defaultProactivePreferences();
  let text: string;
  try {
    text = store.read(PREFERENCES_FILE);
  } catch (error) {
    log?.(`[review] Could not read ${PREFERENCES_FILE}: ${(error as Error).message}`);
    return defaultProactivePreferences();
  }
  if (!text.trim()) return defaultProactivePreferences();
  const prefs = parseProactivePreferences(text);
  const summary = prefs.problems.join('; ');
  if (summary !== (logged.get(store) ?? '')) {
    logged.set(store, summary);
    if (summary) log?.(`[review] ${PREFERENCES_FILE} When section: ${summary}`);
  }
  return prefs;
}

const minuteOf = (at: number, zone: string) => {
  const [h, m] = localTime(at, zone).split(':').map(Number);
  return h! * 60 + m!;
};

/** Outside every allowed window, in the user's local wall time (DST-aware). */
export function isQuiet(now: number, prefs: Windows, zone: string): boolean {
  const today = localDate(now, zone);
  const minute = minuteOf(now, zone);
  for (const window of windowsFor(prefs, isoWeekday(today))) {
    if (window.end > window.start ? minute >= window.start && minute < window.end : minute >= window.start)
      return false;
  }
  for (const window of windowsFor(prefs, isoWeekday(addDays(today, -1)))) {
    if (window.end <= window.start && minute < window.end) return false;
  }
  return true;
}

const hhmm = (minute: number) =>
  `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;

/** When a window of `date` opens: its start; a start in an hour skipped by DST opens at the jump (02:30 → 03:00). */
function windowOpens(date: string, window: AllowedWindow, zone: string): number {
  let at = zonedInstant(date, hhmm(window.start), zone);
  for (let step = 0; step < 90; step++) {
    const before = at - 60_000;
    if (localDate(before, zone) !== date || minuteOf(before, zone) < window.start) break;
    at = before;
  }
  return at;
}

/** When the first window of a local date opens (the morning review's time that day); undefined on a day off. */
export function firstWindowStart(date: string, prefs: Windows, zone: string): number | undefined {
  const starts = windowsFor(prefs, isoWeekday(date)).map(window => windowOpens(date, window, zone));
  return starts.length ? Math.min(...starts) : undefined;
}

/** `now` when it is allowed, else the start of the next allowed window (undefined only if none within 8 days). */
export function nextAllowed(now: number, prefs: Windows, zone: string): number | undefined {
  if (!isQuiet(now, prefs, zone)) return now;
  const today = localDate(now, zone);
  for (let day = 0; day <= 8; day++) {
    const date = addDays(today, day);
    let best: number | undefined;
    for (const window of windowsFor(prefs, isoWeekday(date))) {
      const at = windowOpens(date, window, zone);
      if (at > now && (best === undefined || at < best) && !isQuiet(at, prefs, zone)) best = at;
    }
    if (best !== undefined) return best;
  }
  return undefined;
}

const flat = (text: string, limit = 600) =>
  text
    .split(/\n/u)
    .map(line => line.replace(LIST_MARK, '').trim())
    .filter(Boolean)
    .join('; ')
    .slice(0, limit);

/** For the review's input; '' when the user wrote none of Tell / Never / How. */
export function proactivePromptBlock(prefs: Pick<ProactivePreferences, 'tellMe' | 'neverTell' | 'how'>): string {
  const lines = [
    prefs.tellMe.trim() && `- Tell me about: ${flat(prefs.tellMe)}`,
    prefs.neverTell.trim() &&
      `- Never tell me about: ${flat(prefs.neverTell)} (the user does not want these brought up, even when they change)`,
    prefs.how.trim() && `- Format: ${flat(prefs.how)}`,
  ].filter(Boolean);
  if (!lines.length) return '';
  return `The user's proactive message preferences (${PREFERENCES_FILE}, written by the user):\n${lines.join('\n')}`;
}
