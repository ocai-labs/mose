import type { ChatItem } from '@mose/protocol';
import { clockTime, dayOffset, formatAt } from '@/lib/format.ts';
import { t } from '@/lib/i18n.ts';

/** What a time line can go before: messages, a request card, a reminder, a scheduled run's header (its answer then
 * needs none). */
const datedKinds: ReadonlySet<string> = new Set(['user', 'agent', 'request', 'reminder', 'run']);

/**
 * Where the conversation shows a time line: before the first dated message, at a calendar day's start and after a gap
 * of more than thirty minutes. Separators use adjacent dated messages, not render time, so streaming and reloading
 * cannot move them; an item without a time gets none.
 */
export function messageSeparators(items: readonly ChatItem[], zone?: string): Map<string, string> {
  const result = new Map<string, string>();
  let previous: number | undefined;
  for (const item of items) {
    if (!datedKinds.has(item.kind) || !('at' in item) || !item.at) continue;
    const at = Date.parse(item.at);
    if (!Number.isFinite(at)) continue;
    if (previous === undefined || at - previous > 30 * 60_000 || dayOffset(at, zone, previous) !== 0)
      result.set(item.id, item.at);
    previous = at;
  }
  return result;
}

function dayLabel(at: string, zone: string | undefined, now: number): string {
  const days = dayOffset(Date.parse(at), zone, now);
  if (days === 0) return t('Today');
  if (days === -1) return t('Yesterday');
  return formatAt(at, zone, { year: 'numeric', month: 'short', day: 'numeric' });
}

/** Today 3:05 PM, Yesterday 9:00 AM, Oct 14, 2026 3:05 PM. */
export function messageTimeLabel(at: string, zone?: string, now = Date.now()): string {
  return `${dayLabel(at, zone, now)} ${clockTime(at, zone)}`;
}
