// When the nightly memory consolidation runs: only after the user has
// been idle a while and no conversation is busy, once per maintenance day or sooner when the inbox piles up, never
// two at once, and with a pause after a failed attempt. A run that cleared nothing from the inbox stops the inbox trigger
// until the next maintenance day (the inbox would still be full, and every run would find the same lines stuck). The old quota check is gone; with no model there is nothing
// to run (maintenance.ts checks that).
import { addDays, localDate, zonedInstant } from '../shared/time.ts';

export const maintenancePolicy = {
  /** The local time a maintenance day starts. */
  dayStarts: '04:00',
  /** Minutes the user must have been idle. */
  idleMinutes: 10,
  /** Minutes between two attempts, so a failure is not retried at once. */
  retryMinutes: 10,
  /** More inbox entries than this run a consolidation without waiting for the next day. */
  inboxLimit: 40,
} as const;

/**
 * The maintenance day `now` falls in, YYYY-MM-DD in the user's zone: the local date, except that the day starts at
 * 04:00, so 03:59 still belongs to the day before. Exact across daylight-saving changes.
 */
export function maintenanceDay(now: Date, tz?: string): string {
  const day = localDate(now, tz);
  return now.getTime() >= zonedInstant(day, maintenancePolicy.dayStarts, tz) ? day : addDays(day, -1);
}

export interface ConsolidationState {
  now: Date;
  /** When the user last did something (ms). */
  lastActivity: number;
  /** When the last consolidation started, whatever its outcome (ms). */
  lastAttempt: number;
  /** A consolidation is running now. */
  running: boolean;
  /** A conversation is in a turn. */
  busy: boolean;
  inboxCount: number;
  /** ISO time of the last consolidation that finished. */
  lastRun?: string | undefined;
  /** The maintenance day on which a run cleared nothing from the inbox: no inbox trigger until the next one. */
  inboxStuckDay?: string | undefined;
}

/** Why a consolidation should start now: the day's run, a full inbox, or nothing (undefined). */
export function consolidationDue(state: ConsolidationState, tz?: string): 'daily' | 'inbox' | undefined {
  const now = state.now.getTime();
  if (state.running || state.busy) return;
  if (now - state.lastActivity < maintenancePolicy.idleMinutes * 60_000) return;
  if (now - state.lastAttempt < maintenancePolicy.retryMinutes * 60_000) return;
  if (dailyDue(state.now, state.lastRun, tz)) return 'daily';
  if (state.inboxCount > maintenancePolicy.inboxLimit && state.inboxStuckDay !== maintenanceDay(state.now, tz))
    return 'inbox';
}

/** Past today's 04:00, and the last run (if any, and readable) was in an earlier maintenance day. */
function dailyDue(now: Date, lastRun: string | undefined, tz?: string): boolean {
  const today = maintenanceDay(now, tz);
  if (today !== localDate(now, tz)) return false; // 00:00–03:59: wait for 04:00
  const last = lastRun === undefined ? Number.NaN : Date.parse(lastRun);
  return !Number.isFinite(last) || maintenanceDay(new Date(last), tz) !== today;
}
