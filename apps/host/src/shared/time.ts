// The user's local clock. The host runs on the user's own PC, so the process zone (TZ in the container, set by
// pnpm host:docker) is the user's, unless they picked another in Settings (server/settings.ts sets it here, and every
// helper below follows at once). The local time goes into each user turn, never into the system prompt, so the
// prompt stays cacheable.

const processZone = (() => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
})();
let chosenZone: string | undefined;

const zone = () => chosenZone ?? processZone;

/** IANA names only ("America/Los_Angeles", "UTC"); offsets such as "+08:00" and unknown names are not zones. */
export function validTimeZone(name: unknown): name is string {
  if (typeof name !== 'string' || name.length > 64 || !/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/u.test(name))
    return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

/** The computer's own zone: the default. */
export const hostZone = (): string => processZone;

/** The user's choice (undefined: back to the computer's). Throws on a name that is not a zone. */
export function setUserZone(name: string | undefined) {
  if (name !== undefined && !validTimeZone(name)) throw new Error(`Invalid time zone: ${String(name).slice(0, 64)}`);
  chosenZone = name;
}

function parts(at: Date | number, tz: string, options: Intl.DateTimeFormatOptions) {
  const format = new Intl.DateTimeFormat('en-US', { timeZone: tz, ...options });
  return Object.fromEntries(format.formatToParts(new Date(at)).map(part => [part.type, part.value]));
}

/** YYYY-MM-DD in the user's zone. */
export function localDate(at: Date | number = Date.now(), tz = zone()): string {
  const p = parts(at, tz, { year: 'numeric', month: '2-digit', day: '2-digit' });
  return `${p.year}-${p.month}-${p.day}`;
}

/** 24-hour HH:MM. */
export function localTime(at: Date | number = Date.now(), tz = zone()): string {
  const p = parts(at, tz, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return `${p.hour}:${p.minute}`;
}

/** The context line each user turn carries: date, weekday, time and zone. */
export function timeContext(at: Date | number = Date.now(), tz = zone()): string {
  const { weekday } = parts(at, tz, { weekday: 'short' });
  return `<context>User local time: ${localDate(at, tz)} (${weekday}) ${localTime(at, tz)}, time zone ${tz} (${utcOffset(at, tz)})</context>`;
}

/** The zone's offset at that moment: 'UTC+08:00', 'UTC-07:00', 'UTC+00:00'. */
function utcOffset(at: Date | number, tz: string): string {
  const offset = (parts(at, tz, { timeZoneName: 'longOffset' }).timeZoneName ?? 'GMT').replace('GMT', 'UTC');
  return offset === 'UTC' ? 'UTC+00:00' : offset;
}

/** The hour (0–23) of the user's local clock. */
export const localHour = (at: Date | number = Date.now(), tz = zone()): number => Number(localTime(at, tz).slice(0, 2));

/** YYYY-MM-DD `days` calendar days after `date` (negative: before). */
export const addDays = (date: string, days: number): string =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/** How far `tz`'s wall clock is ahead of UTC at `ms`, in ms (whole seconds). */
function offsetAt(ms: number, tz: string): number {
  const p = parts(ms, tz, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  return Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!, +p.minute!, +p.second!) - Math.floor(ms / 1000) * 1000;
}

/**
 * Epoch ms of a local wall time (YYYY-MM-DD, HH:MM) in `tz`. A time repeated when the clocks fall back is the first
 * one; a time skipped when they spring forward moves on by the gap (02:30 becomes 03:30).
 */
export function zonedInstant(date: string, time: string, tz = zone()): number {
  const wall = Date.parse(`${date}T${time}:00Z`);
  if (!Number.isFinite(wall)) throw new Error(`Invalid time: ${date} ${time}`);
  // The zone's offsets a day either side cover any change that day; keep those that land on the wall time.
  const offsets = [...new Set([offsetAt(wall - 86_400_000, tz), offsetAt(wall, tz), offsetAt(wall + 86_400_000, tz)])];
  const valid = offsets.map(offset => wall - offset).filter(at => wall - at === offsetAt(at, tz));
  return valid.length ? Math.min(...valid) : wall - offsetAt(wall - 86_400_000, tz);
}

/** The user's zone (see the top of this file): the default zone of every helper here. */
export const userZone = (): string => zone();

/** ISO weekday of a calendar date (YYYY-MM-DD): 1 = Monday … 7 = Sunday. */
export const isoWeekday = (date: string): number => new Date(`${date}T00:00:00Z`).getUTCDay() || 7;

/** HH:MM when `at` falls on the same local day as `now`, else YYYY-MM-DD HH:MM. */
export const localShort = (at: number, now: number, tz = zone()): string =>
  localDate(at, tz) === localDate(now, tz) ? localTime(at, tz) : `${localDate(at, tz)} ${localTime(at, tz)}`;

/** 'YYYY-MM-DD HH:MM UTC+08:00': a local time with its offset, for messages the model reads. */
export const localStamp = (at: Date | number = Date.now(), tz = zone()): string =>
  `${localDate(at, tz)} ${localTime(at, tz)} ${utcOffset(at, tz)}`;
