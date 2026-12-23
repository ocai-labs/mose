// The maintenance clock: the maintenance day and its 04:00 boundary across daylight-saving changes, when the
// memory consolidation runs, and the minute tick that reaches every conversation's window and checkpoint. No model:
// the consolidation is a stub.
import { describe, expect, it, vi } from 'vitest';
import type { ConsolidationReport } from '../../src/memory/consolidate.ts';
import { Maintenance, type MaintenanceDeps, TICK_MS, type Ticking } from '../../src/memory/maintenance.ts';
import { consolidationDue, maintenanceDay } from '../../src/memory/scheduler.ts';
import { addDays, localHour, zonedInstant } from '../../src/shared/time.ts';

const LA = 'America/Los_Angeles';
const utc = (iso: string) => new Date(`${iso}Z`);

describe('the maintenance day', () => {
  it('starts at 04:00 local time', () => {
    expect(maintenanceDay(utc('2026-10-19T03:59:59'), 'UTC')).toBe('2026-10-18');
    expect(maintenanceDay(utc('2026-10-19T04:00:00'), 'UTC')).toBe('2026-10-19');
    expect(maintenanceDay(utc('2026-10-19T23:59:00'), 'UTC')).toBe('2026-10-19');
    // In Los Angeles: the day before crosses a month; 04:00 PDT is 11:00 UTC.
    expect(maintenanceDay(utc('2026-12-01T11:00:00'), LA)).toBe('2026-11-30'); // 03:00 PST
    expect(maintenanceDay(utc('2026-10-19T10:59:00'), LA)).toBe('2026-10-18');
    expect(maintenanceDay(utc('2026-10-19T11:00:00'), LA)).toBe('2026-10-19');
  });

  it('keeps the 04:00 boundary exact on the days the clocks change', () => {
    // Spring forward (2026-03-08, 02:00 → 03:00): 04:00 is already PDT, 11:00 UTC.
    expect(maintenanceDay(utc('2026-03-08T10:59:00'), LA)).toBe('2026-03-07');
    expect(maintenanceDay(utc('2026-03-08T11:00:00'), LA)).toBe('2026-03-08');
    // Fall back (2026-11-01, 02:00 → 01:00): 04:00 is PST, 12:00 UTC; 11:30 UTC is 03:30 local.
    expect(maintenanceDay(utc('2026-11-01T11:30:00'), LA)).toBe('2026-10-31');
    expect(maintenanceDay(utc('2026-11-01T12:00:00'), LA)).toBe('2026-11-01');
  });

  it('finds local wall times across gaps and repeats', () => {
    expect(zonedInstant('2026-12-07', '04:00', LA)).toBe(utc('2026-12-07T12:00:00').getTime());
    expect(zonedInstant('2026-07-01', '04:00', LA)).toBe(utc('2026-07-01T11:00:00').getTime());
    // 02:30 does not exist on the spring-forward day: it moves on by the gap to 03:30 PDT.
    expect(zonedInstant('2026-03-08', '02:30', LA)).toBe(utc('2026-03-08T10:30:00').getTime());
    // 01:30 happens twice on the fall-back day: the first one, PDT.
    expect(zonedInstant('2026-11-01', '01:30', LA)).toBe(utc('2026-11-01T08:30:00').getTime());
    expect(zonedInstant('2026-12-07', '04:00', 'Asia/Shanghai')).toBe(utc('2026-12-06T20:00:00').getTime());
    expect(() => zonedInstant('2026-13-40', '04:00', LA)).toThrow('Invalid time');
    expect(localHour(utc('2026-03-08T11:00:00'), LA)).toBe(4);
  });

  it('adds calendar days across months and years', () => {
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
  });
});

describe('when the consolidation is due', () => {
  const base = {
    now: utc('2026-10-19T12:00:00'),
    lastActivity: utc('2026-10-19T11:00:00').getTime(),
    lastAttempt: Number.NEGATIVE_INFINITY,
    running: false,
    busy: false,
    inboxCount: 0,
  };
  it('is due once per maintenance day, or when more than 40 entries wait', () => {
    expect(consolidationDue(base, 'UTC')).toBe('daily');
    expect(consolidationDue({ ...base, lastRun: '2026-10-19T04:10:00Z' }, 'UTC')).toBeUndefined();
    expect(consolidationDue({ ...base, lastRun: '2026-10-19T03:59:00Z' }, 'UTC')).toBe('daily');
    expect(consolidationDue({ ...base, lastRun: 'garbled' }, 'UTC')).toBe('daily');
    const done = { ...base, lastRun: '2026-10-19T05:00:00Z' };
    expect(consolidationDue({ ...done, inboxCount: 40 }, 'UTC')).toBeUndefined();
    expect(consolidationDue({ ...done, inboxCount: 41 }, 'UTC')).toBe('inbox');
  });
  it('never while running or busy, before ten idle minutes, or within ten minutes of the last attempt', () => {
    const now = base.now.getTime();
    expect(consolidationDue({ ...base, running: true }, 'UTC')).toBeUndefined();
    expect(consolidationDue({ ...base, busy: true }, 'UTC')).toBeUndefined();
    expect(consolidationDue({ ...base, lastActivity: now - 9 * 60_000 }, 'UTC')).toBeUndefined();
    expect(consolidationDue({ ...base, lastActivity: now - 10 * 60_000 }, 'UTC')).toBe('daily');
    expect(consolidationDue({ ...base, lastAttempt: now - 9 * 60_000 }, 'UTC')).toBeUndefined();
    expect(consolidationDue({ ...base, lastAttempt: now - 10 * 60_000 }, 'UTC')).toBe('daily');
  });
});

type Outcome = Pick<ConsolidationReport, 'outcome' | 'removed'>;

/** A Maintenance on a fake clock (local time, like the host) with a captured timer and a stub consolidation. */
function harness(start: Date, extra: Partial<MaintenanceDeps> = {}) {
  let clock = start.getTime();
  const state = { busy: false, inbox: 0, model: true, lastRun: undefined as string | undefined };
  const logs: string[] = [];
  const timer: { callback?: () => void; ms?: number } = {};
  const windows: Ticking[] = [];
  const consolidate = vi.fn(async (_signal: AbortSignal): Promise<Outcome> => ({ outcome: 'done', removed: 1 }));
  const clearTimer = vi.fn();
  const maintenance = new Maintenance({
    now: () => new Date(clock),
    setInterval: ((callback: () => void, ms: number) => {
      Object.assign(timer, { callback, ms });
      return 7;
    }) as unknown as typeof setInterval,
    clearInterval: clearTimer as unknown as typeof clearInterval,
    windows: () => windows,
    busy: () => state.busy,
    inboxCount: () => state.inbox,
    hasModel: () => state.model,
    lastRun: () => state.lastRun,
    setLastRun: at => {
      state.lastRun = at;
    },
    consolidate,
    log: line => logs.push(line),
    ...extra,
  });
  /** Moves the clock to `at` and ticks. */
  const tickAt = (at: Date) => {
    clock = at.getTime();
    return maintenance.tick();
  };
  return { maintenance, state, logs, timer, windows, consolidate, clearTimer, tickAt };
}

const local = (day: number, hour: number, minute = 0) => new Date(2026, 9, day, hour, minute);

describe('the maintenance clock', () => {
  it('waits for 04:00 and ten idle minutes, then runs once that maintenance day', async () => {
    const { tickAt, consolidate, state, logs } = harness(local(19, 3, 55));
    await tickAt(local(19, 3, 59));
    await tickAt(local(19, 4, 4)); // idle only nine minutes
    expect(consolidate).not.toHaveBeenCalled();
    await tickAt(local(19, 4, 5));
    expect(consolidate).toHaveBeenCalledOnce();
    expect(state.lastRun).toBe(local(19, 4, 5).toISOString());
    expect(logs).toContain('[memory] Consolidation started (daily)');
    await tickAt(local(19, 18));
    await tickAt(local(20, 3, 59));
    expect(consolidate).toHaveBeenCalledOnce();
    await tickAt(local(20, 4));
    expect(consolidate).toHaveBeenCalledTimes(2);
  });

  it('waits while a conversation is busy, and the user doing something restarts the idle clock', async () => {
    const { maintenance, tickAt, consolidate, state } = harness(local(19, 3));
    state.busy = true;
    await tickAt(local(19, 4, 30));
    expect(consolidate).not.toHaveBeenCalled();
    state.busy = false;
    maintenance.touch(local(19, 4, 30).getTime());
    await tickAt(local(19, 4, 39));
    expect(consolidate).not.toHaveBeenCalled();
    await tickAt(local(19, 4, 40));
    expect(consolidate).toHaveBeenCalledOnce();
  });

  it('runs before 04:00 when more than 40 inbox entries wait', async () => {
    const { tickAt, consolidate, state, logs } = harness(local(19, 1));
    state.inbox = 40;
    await tickAt(local(19, 2));
    expect(consolidate).not.toHaveBeenCalled();
    state.inbox = 41;
    await tickAt(local(19, 2, 1));
    expect(consolidate).toHaveBeenCalledOnce();
    expect(logs).toContain('[memory] Consolidation started (inbox is full)');
  });

  it('never runs two at once', async () => {
    const { maintenance, tickAt, consolidate, state } = harness(local(19, 3));
    let release!: () => void;
    consolidate.mockImplementationOnce(
      () => new Promise<Outcome>(resolve => (release = () => resolve({ outcome: 'done', removed: 3 }))),
    );
    state.inbox = 100;
    const first = tickAt(local(19, 4, 30));
    expect(maintenance.running).toBe(true);
    await tickAt(local(19, 5, 30));
    await tickAt(local(19, 6, 30));
    expect(consolidate).toHaveBeenCalledOnce();
    release();
    await first;
    expect(maintenance.running).toBe(false);
    await tickAt(local(19, 6, 31)); // the inbox is still full
    expect(consolidate).toHaveBeenCalledTimes(2);
  });

  it('waits ten minutes after a failure before it tries again, and records only a run that finished', async () => {
    const { tickAt, consolidate, state, logs } = harness(local(19, 3));
    consolidate.mockRejectedValueOnce(new Error('offline'));
    await expect(tickAt(local(19, 5))).resolves.toBeUndefined();
    expect(state.lastRun).toBeUndefined();
    expect(logs.at(-1)).toMatch(/Consolidation failed: offline/);
    await tickAt(local(19, 5, 9));
    expect(consolidate).toHaveBeenCalledOnce();
    await tickAt(local(19, 5, 10));
    expect(consolidate).toHaveBeenCalledTimes(2);
    expect(state.lastRun).toBe(local(19, 5, 10).toISOString());
  });

  it('does not record a run whose routing call failed (the real consolidation resolves): it retries after ten minutes', async () => {
    const { tickAt, consolidate, state, logs } = harness(local(19, 3));
    consolidate.mockResolvedValueOnce({ outcome: 'route-failed', removed: 0 });
    await tickAt(local(19, 5));
    expect(state.lastRun).toBeUndefined();
    expect(logs.at(-1)).toMatch(/Consolidation failed: the routing call failed; next try in 10 minutes/);
    await tickAt(local(19, 5, 9));
    expect(consolidate).toHaveBeenCalledOnce();
    await tickAt(local(19, 5, 10));
    expect(consolidate).toHaveBeenCalledTimes(2);
    expect(state.lastRun).toBe(local(19, 5, 10).toISOString());
  });

  it('stops triggering on a full inbox for the rest of the maintenance day once a run cleared nothing', async () => {
    const { tickAt, consolidate, state } = harness(local(19, 1));
    state.inbox = 50;
    state.lastRun = local(18, 5).toISOString();
    consolidate.mockResolvedValue({ outcome: 'done', removed: 0 });
    await tickAt(local(19, 2));
    expect(consolidate).toHaveBeenCalledOnce();
    // Still before 04:00, the same maintenance day: the inbox is still full, but nothing more runs.
    await tickAt(local(19, 2, 30));
    await tickAt(local(19, 3, 50));
    expect(consolidate).toHaveBeenCalledOnce();
    // The next maintenance day: the daily run (which clears nothing either), then no inbox trigger that day.
    await tickAt(local(19, 4, 10));
    expect(consolidate).toHaveBeenCalledTimes(2);
    await tickAt(local(19, 9));
    expect(consolidate).toHaveBeenCalledTimes(2);
    // A run that clears something leaves the inbox trigger on.
    consolidate.mockResolvedValue({ outcome: 'done', removed: 5 });
    await tickAt(local(20, 4, 10));
    expect(consolidate).toHaveBeenCalledTimes(3);
    await tickAt(local(20, 4, 20));
    expect(consolidate).toHaveBeenCalledTimes(4);
  });

  it('does nothing without a model, and runs as soon as one is set up', async () => {
    const { tickAt, consolidate, state } = harness(local(19, 3));
    state.model = false;
    state.inbox = 100;
    await tickAt(local(19, 5));
    await tickAt(local(19, 5, 1));
    expect(consolidate).not.toHaveBeenCalled();
    state.model = true;
    await tickAt(local(19, 5, 2));
    expect(consolidate).toHaveBeenCalledOnce();
  });

  it('ticks every window and checkpoint each minute, and one that throws does not stop the rest', async () => {
    const seen: string[] = [];
    const ticker = (name: string, fail?: 'throw' | 'reject'): Ticking => ({
      tick(now) {
        seen.push(`${name}@${now}`);
        if (fail === 'throw') throw new Error(`${name} broke`);
        if (fail === 'reject') return Promise.reject(new Error(`${name} broke later`));
      },
    });
    const checkpoints = [ticker('c1', 'reject'), ticker('c2')];
    const { maintenance, windows, timer, logs } = harness(local(19, 12), { checkpoints: () => checkpoints });
    windows.push(ticker('w1', 'throw'), ticker('w2'));
    maintenance.start();
    maintenance.start(); // a second start keeps the one timer
    expect(timer.ms).toBe(TICK_MS);
    timer.callback!();
    const now = local(19, 12).getTime();
    expect(seen).toEqual([`w1@${now}`, `w2@${now}`, `c1@${now}`, `c2@${now}`]);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(logs).toEqual([
      '[memory] A window tick failed: w1 broke',
      '[memory] A checkpoint tick failed: c1 broke later',
    ]);
    // A window list that itself throws is logged too; the checkpoints still tick.
    const broken = harness(local(19, 12), {
      windows: () => {
        throw new Error('no list');
      },
      checkpoints: () => checkpoints,
    });
    seen.length = 0;
    await broken.maintenance.tick();
    expect(seen).toHaveLength(2);
    expect(broken.logs).toContain('[memory] A window tick failed: no list');
  });

  it.each(['rejects', 'resolves aborted'] as const)(
    'close stops the timer, aborts a running consolidation (which %s) and waits for it',
    async how => {
      const { maintenance, tickAt, consolidate, clearTimer, state, logs, windows } = harness(local(19, 3));
      let signal!: AbortSignal;
      let stopped = false;
      consolidate.mockImplementationOnce(
        received =>
          new Promise<Outcome>((resolve, reject) => {
            signal = received;
            received.addEventListener('abort', () =>
              setTimeout(() => {
                stopped = true;
                if (how === 'rejects') reject(new Error('aborted'));
                else resolve({ outcome: 'aborted', removed: 0 });
              }, 5),
            );
          }),
      );
      maintenance.start();
      const running = tickAt(local(19, 5));
      const closed = maintenance.close();
      expect(clearTimer).toHaveBeenCalledWith(7);
      expect(signal.aborted).toBe(true);
      await closed;
      expect(stopped).toBe(true);
      await running;
      expect(state.lastRun).toBeUndefined();
      expect(logs.at(-1)).toBe('[memory] Consolidation stopped: the host is closing');
      const late = vi.fn();
      windows.push({ tick: late });
      await tickAt(local(20, 5));
      expect(late).not.toHaveBeenCalled();
      expect(consolidate).toHaveBeenCalledOnce();
    },
  );
});
