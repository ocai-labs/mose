// The right panel's Activity and Takeovers wording: entries grouped by day, a row's title and line, and how long the
// user held the browser. Times show in the browser's zone unless one is given.
import { type ActivityEntry, MAIN, type Takeover } from '@mose/protocol';
import { clockTime, dayOffset, formatAt } from '@/lib/format.ts';
import { t } from '@/lib/i18n.ts';

/** Today / Yesterday / a date, for grouping a list by day. */
export function dayLabel(at: string, zone?: string, now = Date.now()): string {
  const days = dayOffset(Date.parse(at), zone, now);
  if (days === 0) return t('Today');
  if (days === -1) return t('Yesterday');
  const sameYear = formatAt(at, zone, { year: 'numeric' }) === formatAt(now, zone, { year: 'numeric' });
  return formatAt(at, zone, { month: 'long', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) });
}

/** Consecutive items that fall on the same day, in the given order (newest first stays newest first). An item whose
 * time cannot be read goes with the group before it, or under Recent when it comes first. */
export function groupByDay<T extends { at: string }>(
  list: readonly T[],
  zone?: string,
  now = Date.now(),
): { label: string; items: T[] }[] {
  const groups: { label: string; items: T[] }[] = [];
  for (const item of list) {
    const readable = Number.isFinite(Date.parse(item.at));
    const last = groups.at(-1);
    const label = readable ? dayLabel(item.at, zone, now) : (last?.label ?? t('Recent'));
    if (last?.label === label) last.items.push(item);
    else groups.push({ label, items: [item] });
  }
  return groups;
}

/** How an entry ended, in a word or two. */
export function activityStatusLabel(status: ActivityEntry['status']): string {
  switch (status) {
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
    case 'interrupted':
      return t('Interrupted');
    case 'sent':
      return t('Sent');
    case 'quiet':
      return t('Quiet');
    case 'said':
      return t('Said');
  }
}

/** The host's (English) name for main, which a main row carries as its title when it has no item of its own. */
const HOST_MAIN_NAME = 'Main chat';

/**
 * A row's title: the morning review's own name, else the entry's title, else the conversation. The host writes a
 * topic's row as "topic · item" and main's as the item alone, or main's English name when there is none: that name
 * is shown in the page's language.
 */
export function activityTitle(entry: Pick<ActivityEntry, 'kind' | 'title' | 'conversation'>): string {
  if (entry.kind === 'review') return t('Morning review');
  const title = entry.title.replace(/\s+/g, ' ').trim();
  const main = entry.conversation === MAIN;
  if (main && title === HOST_MAIN_NAME) return t('Main chat');
  if (title) return title;
  return main ? t('Main chat') : t('Side chat');
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

/**
 * The line under a row's title: how it ended, then its summary. A review says whether it spoke, and how many
 * entries a quiet one read: Quiet · 3 items.
 */
export function activityLine(entry: Pick<ActivityEntry, 'kind' | 'status' | 'summary' | 'count'>): string {
  const summary = oneLine(entry.summary);
  if (entry.kind === 'review' && entry.status === 'quiet') {
    const count = entry.count ?? 0;
    return count === 1 ? t('Quiet · {count} item', { count }) : t('Quiet · {count} items', { count });
  }
  const status = activityStatusLabel(entry.status);
  return summary ? `${status} · ${summary}` : status;
}

/** A row's time: the hour (the day is its group's heading). */
export const activityTime = (at: string, zone?: string): string => clockTime(at, zone);

/** How long the user held the browser: Under 1 min, 5 min, 1 h 20 min; undefined while they still hold it. */
export function takeoverLength(takeover: Takeover): string | undefined {
  if (!takeover.returnedAt) return undefined;
  const minutes = Math.round((Date.parse(takeover.returnedAt) - Date.parse(takeover.tookOverAt)) / 60_000);
  if (!Number.isFinite(minutes) || minutes < 1) return t('Under 1 min');
  if (minutes < 60) return t('{minutes} min', { minutes });
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? t('{hours} h {minutes} min', { hours, minutes: rest }) : t('{hours} h', { hours });
}
