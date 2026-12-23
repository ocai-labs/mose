// Times in the browser's zone and the page's language.
import { intlLocale } from './i18n.ts';

const formats = new Map<string, Intl.DateTimeFormat>();
function format(zone: string | undefined, options: Intl.DateTimeFormatOptions, locale = intlLocale()) {
  const key = JSON.stringify([zone, options, locale]);
  let value = formats.get(key);
  if (!value) {
    try {
      value = new Intl.DateTimeFormat(locale, { ...options, ...(zone ? { timeZone: zone } : {}) });
    } catch {
      value = new Intl.DateTimeFormat(locale, options);
    }
    formats.set(key, value);
  }
  return value;
}
const day = (at: number, zone?: string) =>
  format(zone, { year: 'numeric', month: '2-digit', day: '2-digit' }, 'en-CA').format(at);

/** A time in `zone` (the browser's own when undefined), in the page's language unless `locale` is given. */
export function formatAt(
  at: string | number,
  zone: string | undefined,
  options: Intl.DateTimeFormatOptions,
  locale = intlLocale(),
): string {
  const ms = typeof at === 'number' ? at : Date.parse(at);
  return Number.isFinite(ms) ? format(zone, options, locale).format(ms) : '';
}

/** Calendar days from today to `at` in the zone: 0 today, -1 yesterday, 1 tomorrow. */
export function dayOffset(at: number, zone?: string, now = Date.now()): number {
  return Math.round((Date.parse(day(at, zone)) - Date.parse(day(now, zone))) / 86400_000);
}

/**
 * A time of day the way the page's language writes it (9:00 AM, 09:00 in Chinese): one formatter for every list
 * (Upcoming, Activity, a message's time), so they agree.
 */
export const clockTime = (at: string | number, zone?: string): string =>
  formatAt(at, zone, { hour: 'numeric', minute: '2-digit' });

/** A local time of day ('09:00', no date or zone) the way clockTime writes one: 9:00 AM, 09:00 in Chinese. */
export function wallClock(time: string): string {
  const match = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  if (!match) return time;
  return formatAt(Date.UTC(2000, 0, 1, Number(match[1]), Number(match[2])), 'UTC', {
    hour: 'numeric',
    minute: '2-digit',
  });
}

/** Dec 7, 4:10 AM: a date and time in the page's language. */
export function formatDateTime(at: string | number, zone?: string) {
  return formatAt(at, zone, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/** 10.14.26, the same in every language. */
export function formatShortDate(at: string | number, zone?: string) {
  return formatAt(at, zone, { month: '2-digit', day: '2-digit', year: '2-digit' }, 'en-US').replaceAll('/', '.');
}
