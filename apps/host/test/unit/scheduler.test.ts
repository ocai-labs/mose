// The scheduler's rules (in code, tested without a model) on a fake clock over a real
// TranscriptStore (or, where a repeated skip's row is taken back out, an in-memory repo): catch-up and late runs,
// anchored intervals, the ends (until, maxRuns, once), the cap, skips and retries (every skip retries), zone changes,
// Run now (refused with the page's text rather than skipped), the kept report, the view.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScheduleViewSchema } from '@mose/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TranscriptStore } from '../../src/chat/transcript.ts';
import {
  MAX_SCHEDULES,
  RETRY_NO_MODEL_MS,
  type ScheduleInput,
  Scheduler,
  TICK_MS,
} from '../../src/schedules/scheduler.ts';
import type { FireResult, FireRun, Schedule, ScheduleRepo, ScheduleRun } from '../../src/schedules/types.ts';
import { ScheduleError, USER_REFUSALS, userRefusal } from '../../src/schedules/when.ts';

const LA = 'America/Los_Angeles';
const START = Date.parse('2026-10-19T16:00:00Z'); // Mon 09:00 PDT
const MIN = 60_000;

const directories: string[] = [];
const stores: TranscriptStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});
const store = (file = ':memory:') => {
  const s = new TranscriptStore(file);
  stores.push(s);
  return s;
};
const tempFile = () => {
  const directory = mkdtempSync(join(tmpdir(), 'mose-scheduler-'));
  directories.push(directory);
  return join(directory, 'transcript.db');
};

/** ScheduleRepo in memory, with the proposed removeRun. */
function memoryRepo(): ScheduleRepo & { removeRun(id: string): void; rows: ScheduleRun[] } {
  const schedules = new Map<string, Schedule>();
  const rows: ScheduleRun[] = [];
  return {
    rows,
    load: () => [...schedules.values()].map(s => structuredClone(s)),
    save: s => void schedules.set(s.id, structuredClone(s)),
    remove: id => {
      schedules.delete(id);
      for (let i = rows.length - 1; i >= 0; i--) if (rows[i]!.scheduleId === id) rows.splice(i, 1);
    },
    addRun: r => void rows.push({ ...r }),
    removeRun: id => {
      const i = rows.findIndex(r => r.id === id);
      if (i >= 0) rows.splice(i, 1);
    },
    endRun: (id, patch) => void Object.assign(rows.find(r => r.id === id) ?? {}, patch),
    runs: (id, limit) => rows.filter(r => r.scheduleId === id).slice(-limit),
    recentRuns: limit => rows.slice(-limit),
    openRuns: () => rows.filter(r => !r.status),
    runByTurn: turnId => rows.find(r => r.turnId === turnId),
  };
}

type Fired = { schedule: Schedule; run: FireRun; runId: string };

/** A scheduler on a fake clock; `reply` decides what Fire returns (default: a reminder is sent, a task starts). */
function harness(
  o: {
    repo?: ScheduleRepo;
    now?: number;
    zone?: string;
    min?: number;
    reply?: (s: Schedule, run: FireRun) => FireResult;
    running?: (s: Schedule) => boolean;
  } = {},
) {
  const clock = { now: o.now ?? START, zone: o.zone ?? LA };
  const repo = o.repo ?? store();
  const fired: Fired[] = [];
  const changed = vi.fn();
  const log = vi.fn();
  const scheduler = new Scheduler(repo, {
    now: () => clock.now,
    zone: () => clock.zone,
    changed,
    log,
    ...(o.min === undefined ? {} : { minIntervalMinutes: o.min }),
    ...(o.running ? { running: o.running } : {}),
    fire: (schedule, run, runId) => {
      const result =
        o.reply?.(schedule, run) ??
        (schedule.kind === 'reminder' ? { ended: { status: 'sent' as const } } : { started: true as const });
      if (!('skipped' in result)) fired.push({ schedule, run, runId });
      return result;
    },
  });
  return {
    scheduler,
    repo,
    fired,
    changed,
    log,
    clock,
    at: (time: string) => {
      clock.now = Date.parse(time);
    },
    advance: (ms: number) => {
      clock.now += ms;
    },
    /** Ticks at every step until `ms` has passed. */
    run: (ms: number, step = 30_000) => {
      for (let t = 0; t < ms; t += step) {
        clock.now += step;
        scheduler.tick();
      }
    },
  };
}

const task = (patch: Partial<ScheduleInput> = {}): ScheduleInput => ({
  kind: 'task',
  title: 'Prices',
  prompt: 'Check the price of example.com',
  when: { everyMinutes: 15 },
  ...patch,
});
const reminder = (patch: Partial<ScheduleInput> = {}): ScheduleInput => ({
  kind: 'reminder',
  title: 'Water',
  message: 'Drink some water',
  when: { everyMinutes: 15 },
  ...patch,
});

describe('Scheduler: firing', () => {
  it('fires due schedules on the tick, on the creation cadence, late only after 2 minutes', () => {
    const h = harness();
    const s = h.scheduler.create(reminder(), 'main');
    expect(s).toMatchObject({ status: 'active', conversation: 'main', zone: LA, nextAt: '2026-10-19T16:15:00.000Z' });
    h.advance(15 * MIN - 1);
    h.scheduler.tick();
    expect(h.fired).toHaveLength(0);
    h.advance(1 + 2 * MIN); // exactly 2 minutes after the slot: not late
    h.scheduler.tick();
    h.advance(15 * MIN + 1); // 2 min 1 ms after 16:30: late
    h.scheduler.tick();
    expect(h.fired.map(f => [f.run.n, iso(f.run.slot), f.run.late, f.run.manual])).toEqual([
      [1, '2026-10-19T16:15:00.000Z', false, false],
      [2, '2026-10-19T16:30:00.000Z', true, false],
    ]);
    // Still on the :00/:15/:30/:45 grid, though the runs started late.
    expect(h.scheduler.get(s.id)).toMatchObject({
      runCount: 2,
      nextAt: '2026-10-19T16:45:00.000Z',
      lastStatus: 'sent',
    });
    expect(h.scheduler.get(s.id)!.lastResult).toBe('Drink some water');
    const rows = h.repo.runs(s.id, 10);
    expect(rows.map(r => [r.n, r.late, r.manual, r.status, r.result, r.slot])).toEqual([
      [1, false, false, 'sent', 'Drink some water', '2026-10-19T16:15:00.000Z'],
      [2, true, false, 'sent', 'Drink some water', '2026-10-19T16:30:00.000Z'],
    ]);
    // The run id Fire got is the row's.
    expect(rows.map(r => r.id)).toEqual(h.fired.map(f => f.runId));
    expect(h.changed).toHaveBeenCalled();
  });

  it('catches up once for slots missed while the host was off, and runs a missed once late', () => {
    const file = tempFile();
    const first = harness({ repo: store(file) });
    const daily = first.scheduler.create(task({ title: 'Flights', when: { daily: '09:00' } }), 'main');
    const every = first.scheduler.create(task({ title: 'News' }), 'topic-1');
    const once = first.scheduler.create(reminder({ title: 'Pills', when: { at: '2026-10-20 08:00' } }), 'main');
    // Three days off; a new host loads the same store.
    const second = harness({ repo: store(file), now: Date.parse('2026-10-23T20:00:00Z') });
    second.scheduler.tick();
    second.scheduler.tick();
    expect(second.fired.map(f => [f.schedule.id, f.run.n, f.run.late])).toEqual([
      [every.id, 1, true],
      [once.id, 1, true],
      [daily.id, 1, true],
    ]);
    expect(second.scheduler.get(daily.id)).toMatchObject({ runCount: 1, nextAt: '2026-10-24T16:00:00.000Z' });
    expect(second.scheduler.get(every.id)).toMatchObject({ runCount: 1, nextAt: '2026-10-23T20:15:00.000Z' });
    expect(second.scheduler.get(once.id)).toMatchObject({ status: 'done', runCount: 1 });
    expect(second.scheduler.get(once.id)!.nextAt).toBeUndefined();
  });

  it('waits while a run of it is still going, then runs once', () => {
    let busy = true;
    const h = harness({ running: () => busy });
    const s = h.scheduler.create(task(), 'main');
    h.run(40 * MIN);
    expect(h.fired).toHaveLength(0);
    expect(h.scheduler.get(s.id)!.nextAt).toBe('2026-10-19T16:15:00.000Z');
    busy = false;
    h.scheduler.tick();
    expect(h.fired.map(f => f.run.late)).toEqual([true]);
    expect(h.scheduler.get(s.id)!.nextAt).toBe('2026-10-19T16:45:00.000Z');
    expect(() => harness({ running: () => true }).scheduler.runNow('nope')).toThrow('not found');
  });

  it('skips a run when Fire throws and tries again 5 minutes later', () => {
    let fail = true;
    const h = harness({
      reply: () => {
        if (fail) throw new Error('boom');
        return { started: true };
      },
    });
    const s = h.scheduler.create(task({ when: { everyMinutes: 60 } }), 'main');
    h.at('2026-10-19T17:00:00Z');
    h.scheduler.tick();
    expect(h.scheduler.get(s.id)).toMatchObject({
      runCount: 0,
      lastStatus: 'skipped',
      lastResult: 'Failed to start: boom; will try again at 10:05',
      nextAt: '2026-10-19T17:05:00.000Z',
    });
    fail = false;
    h.at('2026-10-19T17:05:00Z');
    h.scheduler.tick();
    expect(h.scheduler.get(s.id)).toMatchObject({ runCount: 1, nextAt: '2026-10-19T18:00:00.000Z' });
  });
});

describe('Scheduler: skips', () => {
  it('keeps a skip repeated for the same reason as one row; a new reason or a run adds one', () => {
    let skip: string | undefined = 'You are active in its conversation';
    const repo = memoryRepo();
    const h = harness({
      repo,
      reply: () => (skip ? { skipped: skip } : { started: true }),
    });
    const s = h.scheduler.create(task(), 'main');
    h.run(45 * MIN, 15 * MIN);
    skip = 'No model is configured';
    h.run(30 * MIN, 15 * MIN);
    skip = undefined;
    h.run(15 * MIN, 15 * MIN);
    expect(repo.rows.map(r => [r.status, r.result, r.at])).toEqual([
      // The repeated skip's row (first at 16:15) says when the last of them is tried again: 16:50 (09:50 PDT).
      ['skipped', 'You are active in its conversation; will try again at 09:50', '2026-10-19T16:15:00.000Z'],
      ['skipped', 'No model is configured; will try again at 10:20', '2026-10-19T17:00:00.000Z'],
      [undefined, undefined, '2026-10-19T17:30:00.000Z'],
    ]);
    expect(h.log.mock.calls.filter(([line]) => String(line).includes('skipped'))).toHaveLength(2);
    // A skip does not count as a run.
    expect(h.scheduler.get(s.id)).toMatchObject({ runCount: 1 });
  });

  it('says when it is tried again: the retry, or the next slot when that is sooner (with the date on another day)', () => {
    let reply: FireResult = { skipped: 'You are active in its conversation', retryAt: START + 65 * MIN };
    const h = harness({ reply: () => reply });
    const s = h.scheduler.create(task({ when: { everyMinutes: 15 } }), 'main');
    h.at('2026-10-19T16:15:00Z');
    h.scheduler.tick();
    // Every 15 minutes: the retry 5 minutes on (17:05) is later than the next slot, 16:30 (09:30 PDT).
    expect(h.scheduler.get(s.id)).toMatchObject({
      nextAt: '2026-10-19T16:30:00.000Z',
      lastResult: 'You are active in its conversation; will try again at 09:30',
    });
    reply = { skipped: 'Busy', retryAt: Date.parse('2026-10-19T16:35:00Z') };
    h.at('2026-10-19T16:30:00Z');
    h.scheduler.tick();
    expect(h.scheduler.get(s.id)!.lastResult).toBe('Busy; will try again at 09:35');
    const daily = h.scheduler.create(task({ title: 'Daily', when: { daily: '09:00' } }), 'main');
    reply = { skipped: 'Busy', retryAt: Date.parse('2026-10-21T16:00:00Z') };
    h.at('2026-10-20T16:00:00Z');
    h.scheduler.tick();
    expect(h.scheduler.get(daily.id)!.lastResult).toBe('Busy; will try again at 2026-10-21 09:00');
  });

  it('retries at retryAt when that is sooner than the next slot, else at the next slot', () => {
    let reply: FireResult = { skipped: 'Busy', retryAt: START + 20 * MIN };
    const h = harness({ reply: () => reply });
    const s = h.scheduler.create(task({ when: { everyMinutes: 60 } }), 'main');
    h.at('2026-10-19T17:00:00Z');
    h.scheduler.tick();
    // Next slot 18:00; the retry 16:20 is in the past, so it is as soon as possible (a second on).
    expect(h.scheduler.get(s.id)!.nextAt).toBe('2026-10-19T17:00:01.000Z');
    reply = { skipped: 'Busy', retryAt: Date.parse('2026-10-19T17:05:00Z') };
    h.at('2026-10-19T17:00:01Z');
    h.scheduler.tick();
    expect(h.scheduler.get(s.id)!.nextAt).toBe('2026-10-19T17:05:00.000Z');
    reply = { skipped: 'Quiet', retryAt: Date.parse('2026-10-20T16:00:00Z') };
    h.at('2026-10-19T17:05:00Z');
    h.scheduler.tick();
    expect(h.scheduler.get(s.id)!.nextAt).toBe('2026-10-19T18:00:00.000Z');
    reply = { started: true };
    h.at('2026-10-19T18:00:00Z');
    h.scheduler.tick();
    expect(h.scheduler.get(s.id)).toMatchObject({ runCount: 1, nextAt: '2026-10-19T19:00:00.000Z' });
  });

  it('retries every skip: 5 minutes on when no retry is given, 30 with no model, so a once does not fire every tick', () => {
    let reply: FireResult = { skipped: 'Its conversation is closed', why: 'busy' };
    let calls = 0;
    const h = harness({
      reply: () => {
        calls++;
        return reply;
      },
    });
    const s = h.scheduler.create(reminder({ when: { at: '2026-10-19 09:30' } }), 'topic-1');
    h.at('2026-10-19T16:30:00Z');
    h.scheduler.tick();
    expect(h.scheduler.get(s.id)).toMatchObject({ status: 'active', nextAt: '2026-10-19T16:35:00.000Z' });
    h.run(4 * MIN);
    expect(calls).toBe(1);
    reply = { skipped: 'No model is configured', why: 'noModel' };
    h.at('2026-10-19T16:35:00Z');
    h.scheduler.tick();
    expect(h.scheduler.get(s.id)!.nextAt).toBe(
      new Date(Date.parse('2026-10-19T16:35:00Z') + RETRY_NO_MODEL_MS).toISOString(),
    );
    h.run(29 * MIN);
    expect(calls).toBe(2);
  });

  it('keeps a skipped once due: it runs at its retry', () => {
    let reply: FireResult = { skipped: 'Busy', retryAt: Date.parse('2026-10-19T16:35:00Z') };
    const h = harness({ reply: () => reply });
    const s = h.scheduler.create(reminder({ when: { at: '2026-10-19 09:30' } }), 'topic-1');
    h.at('2026-10-19T16:30:00Z');
    h.scheduler.tick();
    expect(h.scheduler.get(s.id)).toMatchObject({ status: 'active', nextAt: '2026-10-19T16:35:00.000Z' });
    reply = { ended: { status: 'sent' } };
    h.at('2026-10-19T16:35:00Z');
    h.scheduler.tick();
    expect(h.scheduler.get(s.id)).toMatchObject({ status: 'done', runCount: 1, lastStatus: 'sent' });
  });
});

describe('Scheduler: ends', () => {
  it('ends after maxRuns, after until, and a once after it ran', () => {
    const h = harness();
    const counted = h.scheduler.create(reminder({ maxRuns: 3 }), 'main');
    h.run(90 * MIN, 15 * MIN);
    expect(h.fired.filter(f => f.schedule.id === counted.id).map(f => f.run.n)).toEqual([1, 2, 3]);
    expect(h.scheduler.get(counted.id)).toMatchObject({ status: 'done', runCount: 3 });
    expect(h.scheduler.get(counted.id)!.nextAt).toBeUndefined();

    h.at('2026-10-19T18:00:00Z');
    const until = h.scheduler.create(
      reminder({ title: 'Flights', when: { daily: '09:00' }, until: '2026-10-21' }),
      'main',
    );
    expect(h.scheduler.get(until.id)!.until).toBe('2026-10-22T06:59:00.000Z'); // Oct 21 23:59 PDT
    for (const day of ['2026-10-20', '2026-10-21', '2026-10-22']) {
      h.at(`${day}T16:00:30Z`);
      h.scheduler.tick();
    }
    expect(h.fired.filter(f => f.schedule.id === until.id)).toHaveLength(2);
    expect(h.scheduler.get(until.id)).toMatchObject({ status: 'done', runCount: 2 });

    const once = h.scheduler.create(reminder({ title: 'Call', when: { at: '2026-10-23 10:00' } }), 'main');
    h.at('2026-10-23T17:00:10Z');
    h.scheduler.tick();
    h.scheduler.tick();
    expect(h.fired.filter(f => f.schedule.id === once.id).map(f => f.run.late)).toEqual([false]);
    expect(h.scheduler.get(once.id)).toMatchObject({ status: 'done', runCount: 1 });
  });

  it('starts no run after until, even as a catch-up', () => {
    const file = tempFile();
    const first = harness({ repo: store(file) });
    const s = first.scheduler.create(task({ until: '2026-10-19 12:00' }), 'main');
    const second = harness({ repo: store(file), now: Date.parse('2026-10-20T16:00:00Z') });
    second.scheduler.tick();
    expect(second.fired).toHaveLength(0);
    expect(second.scheduler.get(s.id)).toMatchObject({ status: 'done', runCount: 0 });
  });

  it('keeps a task whose last run is going active until recordResult, which ends it', () => {
    const h = harness();
    const s = h.scheduler.create(task({ maxRuns: 1 }), 'main');
    h.run(15 * MIN, 15 * MIN);
    expect(h.scheduler.get(s.id)).toMatchObject({ status: 'active', runCount: 1 });
    expect(h.scheduler.get(s.id)!.nextAt).toBeUndefined();
    h.run(60 * MIN); // the tick leaves it while its run is open
    expect(h.scheduler.get(s.id)!.status).toBe('active');
    const runId = h.fired[0]!.runId;
    h.scheduler.recordResult(runId, 'done', '  Price dropped\n by $20 ');
    expect(h.scheduler.get(s.id)).toMatchObject({
      status: 'done',
      lastStatus: 'done',
      lastResult: 'Price dropped by $20',
    });
    expect(h.repo.runs(s.id, 1)[0]).toMatchObject({ id: runId, status: 'done', result: 'Price dropped by $20' });
    expect(h.repo.runs(s.id, 1)[0]!.endedAt).toBeDefined();
    // A second result for the same run is ignored.
    h.scheduler.recordResult(runId, 'failed', 'late');
    expect(h.scheduler.get(s.id)!.lastStatus).toBe('done');
  });

  it('does not count a run stopped before its turn began (recorded skipped)', () => {
    const h = harness();
    const s = h.scheduler.create(task(), 'topic-1');
    h.run(15 * MIN, 15 * MIN);
    expect(h.scheduler.get(s.id)!.runCount).toBe(1);
    h.scheduler.recordResult(h.fired[0]!.runId, 'skipped', 'Stopped before it started');
    expect(h.scheduler.get(s.id)).toMatchObject({ status: 'active', runCount: 0, lastStatus: 'skipped' });
    expect(h.repo.runs(s.id, 1)[0]).toMatchObject({ status: 'skipped', result: 'Stopped before it started' });
  });

  it('records a running task result without ending a schedule with runs left', () => {
    const h = harness();
    const s = h.scheduler.create(task(), 'topic-1');
    h.run(15 * MIN, 15 * MIN);
    h.scheduler.recordResult(h.fired[0]!.runId, 'no_change');
    expect(h.scheduler.get(s.id)).toMatchObject({ status: 'active', lastStatus: 'no_change', runCount: 1 });
    expect(h.scheduler.get(s.id)!.lastResult).toBeUndefined();
  });
});

describe('Scheduler: create, update, cancel', () => {
  it('validates input with messages for the model, and caps live schedules at 50', () => {
    const h = harness({ zone: 'UTC' });
    const create = (patch: Record<string, unknown>) => () =>
      h.scheduler.create({ ...task({ when: { everyMinutes: 60 } }), ...patch } as ScheduleInput, 'main');
    expect(create({ kind: 'alarm' })).toThrow('kind must be');
    expect(create({ prompt: undefined })).toThrow('Missing prompt');
    expect(create({ message: 'x' })).toThrow('A task takes prompt');
    expect(create({ kind: 'reminder', prompt: undefined })).toThrow('Missing message');
    expect(create({ until: '2026-10-18 10:00' })).toThrow('is in the past');
    expect(create({ until: '2026-10-19 16:30' })).toThrow('until is before the first run');
    expect(create({ maxRuns: 0 })).toThrow('maxRuns');
    expect(create({ maxRuns: 2.5 })).toThrow('maxRuns');
    expect(create({ title: 'x'.repeat(61) })).toThrow('title cannot exceed 60 characters');
    expect(create({ when: { everyMinutes: 5 } })).toThrow(ScheduleError);
    for (let i = 0; i < MAX_SCHEDULES; i++) create({})();
    expect(create({})).toThrow(ScheduleError);
    expect(create({})).toThrow(`at most ${MAX_SCHEDULES}`);
    // An ended one frees a place.
    h.scheduler.cancel(h.scheduler.list()[0]!.id);
    expect(create({})()).toMatchObject({ status: 'active' });
  });

  it('takes a lower minimum interval when configured', () => {
    const h = harness({ min: 1 });
    expect(h.scheduler.create(task({ when: { everyMinutes: 1 } }), 'main').nextAt).toBe('2026-10-19T16:01:00.000Z');
  });

  it('pauses, resumes on the cadence, changes timing, and cancels', () => {
    const h = harness();
    const s = h.scheduler.create(task({ when: { everyMinutes: 30 } }), 'main');
    expect(h.scheduler.update(s.id, { status: 'paused' }).nextAt).toBeUndefined();
    h.run(60 * MIN);
    expect(h.fired).toHaveLength(0);
    h.advance(5 * MIN); // 17:05
    expect(h.scheduler.update(s.id, { status: 'active' }).nextAt).toBe('2026-10-19T17:30:00.000Z');
    expect(h.scheduler.update(s.id, { when: { everyMinutes: 60 }, maxRuns: 3 })).toMatchObject({
      nextAt: '2026-10-19T18:00:00.000Z',
      maxRuns: 3,
    });
    expect(h.scheduler.update(s.id, { title: 'Renamed', prompt: 'New prompt' })).toMatchObject({
      title: 'Renamed',
      prompt: 'New prompt',
      nextAt: '2026-10-19T18:00:00.000Z',
    });
    expect(h.scheduler.update(s.id, { maxRuns: 0 }).maxRuns).toBeUndefined();
    expect(h.scheduler.update(s.id, { until: '2026-10-30' }).until).toBe('2026-10-31T06:59:00.000Z');
    expect(h.scheduler.update(s.id, { until: '' }).until).toBeUndefined();
    expect(() => h.scheduler.update(s.id, { message: 'x' })).toThrow('A task takes prompt');
    expect(() => h.scheduler.update(s.id, { kind: 'reminder' })).toThrow('kind cannot change');
    expect(() => h.scheduler.update(s.id, { status: 'done' as 'paused' })).toThrow('status must be');
    expect(h.scheduler.cancel(s.id)).toMatchObject({ status: 'cancelled' });
    expect(h.scheduler.get(s.id)!.nextAt).toBeUndefined();
    expect(() => h.scheduler.cancel(s.id)).toThrow('already ended');
    expect(() => h.scheduler.update(s.id, { status: 'active' })).toThrow('has ended');
    expect(() => h.scheduler.update('nope', { title: 'x' })).toThrow('not found');
  });

  it('lists by conversation and forgets a deleted conversation', () => {
    const h = harness();
    const a = h.scheduler.create(task(), 'topic-1');
    const b = h.scheduler.create(reminder(), 'main');
    expect(h.scheduler.list('topic-1').map(s => s.id)).toEqual([a.id]);
    expect(h.scheduler.list().map(s => s.id)).toEqual([a.id, b.id]);
    h.changed.mockClear();
    h.scheduler.removeConversation('topic-1');
    expect(h.scheduler.list().map(s => s.id)).toEqual([b.id]);
    expect(h.changed).toHaveBeenCalledTimes(1);
    h.run(15 * MIN, 15 * MIN);
    expect(h.fired.map(f => f.schedule.id)).toEqual([b.id]);
  });
});

describe('Scheduler: Run now', () => {
  it('runs a paused schedule once, leaves it paused, and counts toward maxRuns', () => {
    const h = harness();
    const s = h.scheduler.create(reminder({ maxRuns: 2 }), 'main');
    h.scheduler.update(s.id, { status: 'paused' });
    expect(h.scheduler.runNow(s.id)).toEqual({ ended: { status: 'sent' } });
    expect(h.fired.map(f => [f.run.n, f.run.manual, f.run.late, iso(f.run.slot)])).toEqual([
      [1, true, false, '2026-10-19T16:00:00.000Z'],
    ]);
    expect(h.scheduler.get(s.id)).toMatchObject({ status: 'paused', runCount: 1 });
    expect(h.scheduler.get(s.id)!.nextAt).toBeUndefined();
    expect(h.repo.runs(s.id, 5)[0]).toMatchObject({ manual: true, status: 'sent' });
    h.scheduler.runNow(s.id);
    expect(h.scheduler.get(s.id)).toMatchObject({ status: 'done', runCount: 2 });
    expect(() => h.scheduler.runNow(s.id)).toThrow('has ended');
  });

  it('leaves the plan of an active schedule as it was, and refuses while a run is going', () => {
    let busy = false;
    const h = harness({ running: () => busy });
    const s = h.scheduler.create(task({ when: { daily: '10:00' } }), 'main');
    expect(h.scheduler.runNow(s.id)).toEqual({ started: true });
    expect(h.scheduler.get(s.id)).toMatchObject({ runCount: 1, nextAt: '2026-10-19T17:00:00.000Z' });
    busy = true;
    expect(() => h.scheduler.runNow(s.id)).toThrow(USER_REFUSALS.running);
  });

  it('is refused, not skipped, when it cannot start: no run row, the plan and last result as they were', () => {
    let reply: FireResult = { skipped: 'No model is configured', why: 'noModel' };
    const repo = memoryRepo();
    const h = harness({ repo, reply: () => reply });
    const s = h.scheduler.create(task(), 'main');
    const once = h.scheduler.create(task({ title: 'Once', when: { at: '2026-10-20 09:00' } }), 'main');
    const before = h.scheduler.get(s.id);
    const refused = (id: string) => {
      try {
        h.scheduler.runNow(id);
      } catch (error) {
        return error instanceof ScheduleError ? [error.refusal, error.message] : error;
      }
      return 'ran';
    };
    expect(refused(s.id)).toEqual(['noModel', 'No model is set up.']);
    reply = { skipped: 'Its conversation is busy; will try again in 5 minutes', retryAt: START + 5 * MIN, why: 'busy' };
    expect(refused(s.id)).toEqual(['busy', 'It cannot run right now; try again in a moment.']);
    reply = { skipped: 'The previous run is still going', why: 'running' };
    expect(refused(s.id)).toEqual(['running', 'It is already running.']);
    reply = { skipped: 'The conversation it belongs to no longer exists', why: 'gone' };
    expect(refused(s.id)).toEqual(['gone', 'This schedule no longer exists.']);
    // A one-time schedule is not ended by a Run now that did not start.
    expect(refused(once.id)).toEqual(['gone', 'This schedule no longer exists.']);
    expect(repo.rows).toEqual([]);
    expect(h.scheduler.get(s.id)).toEqual(before);
    expect(h.scheduler.get(once.id)).toMatchObject({ status: 'active', runCount: 0 });
  });
});

describe('Scheduler: the report a run compares with', () => {
  it('keeps the last whole report on the schedule; a run without one, or a skip, leaves it', () => {
    const report = `Price $12. ${'Detail. '.repeat(400)}`;
    let reply: FireResult = { started: true };
    const h = harness({ reply: () => reply });
    const s = h.scheduler.create(task(), 'main');
    h.run(15 * MIN, 15 * MIN);
    h.scheduler.recordResult(h.fired[0]!.runId, 'done', 'Price $12', report);
    const kept = h.scheduler.get(s.id)!.lastReport;
    expect(kept).toMatchObject({ n: 1, status: 'done', at: '2026-10-19T16:15:00.000Z' });
    expect(kept!.text).toHaveLength(2000);
    expect(kept!.text.startsWith('Price $12. Detail.')).toBe(true);
    // The one-line results stay short; the run row's is the page's.
    expect(h.repo.runs(s.id, 1)[0]!.result).toBe('Price $12');
    h.run(15 * MIN, 15 * MIN);
    h.scheduler.recordResult(h.fired[1]!.runId, 'done', 'Stopped before it finished');
    reply = { skipped: 'You are active in its conversation', retryAt: START + 35 * MIN };
    h.run(15 * MIN, 15 * MIN);
    expect(h.scheduler.get(s.id)).toMatchObject({ lastStatus: 'skipped', lastReport: kept });
  });
});

describe('Scheduler: refusals the page shows', () => {
  it('words every refused action of the user with fixed text', () => {
    const h = harness();
    const s = h.scheduler.create(task({ maxRuns: 1 }), 'main');
    const text = (action: () => unknown) => {
      try {
        action();
      } catch (error) {
        return error instanceof ScheduleError ? userRefusal(error) : error;
      }
      return 'done';
    };
    expect(text(() => h.scheduler.update('nope', { status: 'paused' }))).toBe('This schedule no longer exists.');
    expect(text(() => h.scheduler.cancel('nope'))).toBe('This schedule no longer exists.');
    h.scheduler.update(s.id, { status: 'paused' });
    h.scheduler.runNow(s.id);
    h.scheduler.recordResult(h.fired[0]!.runId, 'done', 'ok');
    expect(h.scheduler.get(s.id)!.status).toBe('done');
    expect(text(() => h.scheduler.update(s.id, { status: 'active' }))).toBe('This schedule has ended.');
    expect(text(() => h.scheduler.cancel(s.id))).toBe('This schedule has ended.');
    expect(text(() => h.scheduler.runNow(s.id))).toBe('This schedule has ended.');
    // A paused schedule with no run left cannot resume: it has ended as far as the page goes.
    const spent = h.scheduler.create(task({ title: 'Spent', maxRuns: 1 }), 'main');
    h.scheduler.update(spent.id, { status: 'paused' });
    h.scheduler.runNow(spent.id);
    expect(text(() => h.scheduler.update(spent.id, { status: 'active' }))).toBe('This schedule has ended.');
    expect(Object.values(USER_REFUSALS)).toEqual([
      'It is already running.',
      'It cannot run right now; try again in a moment.',
      'No model is set up.',
      'This schedule no longer exists.',
      'This schedule has ended.',
    ]);
  });
});

describe('Scheduler: time zone', () => {
  it('moves local times to the new zone; intervals and until stay where they are', () => {
    const h = harness();
    const daily = h.scheduler.create(reminder({ title: 'Standup', when: { daily: '09:00' } }), 'main');
    const once = h.scheduler.create(reminder({ title: 'Call', when: { at: '2026-10-21 18:00' } }), 'main');
    const every = h.scheduler.create(task({ until: '2026-10-30' }), 'main');
    expect(daily.nextAt).toBe('2026-10-20T16:00:00.000Z');
    expect(once.nextAt).toBe('2026-10-22T01:00:00.000Z');
    h.changed.mockClear();
    h.clock.zone = 'Asia/Shanghai';
    h.scheduler.tick();
    expect(h.changed).toHaveBeenCalled();
    expect(h.scheduler.get(daily.id)).toMatchObject({ zone: 'Asia/Shanghai', nextAt: '2026-10-20T01:00:00.000Z' });
    expect(h.scheduler.get(once.id)).toMatchObject({ zone: 'Asia/Shanghai', nextAt: '2026-10-21T10:00:00.000Z' });
    expect(h.scheduler.get(every.id)).toMatchObject({
      zone: 'Asia/Shanghai',
      nextAt: '2026-10-19T16:15:00.000Z',
      until: '2026-10-31T06:59:00.000Z',
    });
    expect(h.scheduler.view().find(v => v.id === daily.id)!.when).toBe('Every day 09:00');
  });

  it('falls back to UTC for a zone it cannot use', () => {
    const h = harness({ zone: 'Not/AZone' });
    expect(h.scheduler.create(reminder({ when: { daily: '09:00' } }), 'main')).toMatchObject({
      zone: 'UTC',
      nextAt: '2026-10-20T09:00:00.000Z',
    });
  });
});

describe('Scheduler: view and clock', () => {
  it('lists in the protocol shape: active soonest first, then paused, then ended; the last 20 runs', () => {
    const h = harness({ running: s => s.title === 'Prices' });
    const prices = h.scheduler.create(task({ maxRuns: 100 }), 'topic-1');
    const water = h.scheduler.create(reminder({ when: { everyMinutes: 20 } }), 'main');
    const paused = h.scheduler.create(reminder({ title: 'Later', when: { daily: '08:00' } }), 'main');
    h.scheduler.update(paused.id, { status: 'paused' });
    const gone = h.scheduler.create(reminder({ title: 'Gone' }), 'main');
    h.scheduler.cancel(gone.id);
    h.run(10 * 60 * MIN, 5 * MIN); // water runs every 20 minutes; prices waits while "running"
    const view = h.scheduler.view();
    for (const item of view) expect(ScheduleViewSchema.parse(item)).toEqual(item);
    expect(view.map(v => v.title)).toEqual(['Prices', 'Water', 'Later', 'Gone']);
    expect(view[0]).toMatchObject({
      id: prices.id,
      conversation: 'topic-1',
      kind: 'task',
      status: 'active',
      text: 'Check the price of example.com',
      when: 'Every 15 minutes',
      ends: '0 of 100 runs',
      runCount: 0,
      maxRuns: 100,
      nextAt: '2026-10-19T16:15:00.000Z',
      running: true,
    });
    expect(view[0]!.runs).toBeUndefined();
    expect(view[1]).toMatchObject({ id: water.id, ends: 'Until cancelled', runCount: 30, lastStatus: 'sent' });
    expect(view[1]!.runs).toHaveLength(20);
    expect(view[1]!.runs![19]).toEqual({ at: '2026-10-20T02:00:00.000Z', status: 'sent', result: 'Drink some water' });
    expect(view[2]).toMatchObject({ status: 'paused', when: 'Every day 08:00' });
    expect(view[2]!.nextAt).toBeUndefined();
    expect(view[3]).toMatchObject({ status: 'cancelled' });
  });

  it('gives pages the timing as data: a once as its instant, an interval and a daily as stored, and until', () => {
    const h = harness();
    const once = h.scheduler.create(reminder({ when: { at: '2026-10-21 18:00' } }), 'main');
    const every = h.scheduler.create(task({ when: { everyMinutes: 120 }, until: '2026-10-30' }), 'main');
    const weekdays = h.scheduler.create(reminder({ when: { daily: '07:30', days: [1, 2, 3, 4, 5] } }), 'main');
    const daily = h.scheduler.create(reminder({ when: { daily: '09:00' } }), 'main');
    const view = new Map(h.scheduler.view().map(v => [v.id, v]));
    for (const item of view.values()) expect(ScheduleViewSchema.parse(item)).toEqual(item);
    // 18:00 PDT; the English `when` stays as the fallback.
    expect(view.get(once.id)).toMatchObject({
      timing: { type: 'once', at: '2026-10-22T01:00:00.000Z' },
      when: 'Oct 21 18:00',
    });
    expect(view.get(once.id)!.until).toBeUndefined();
    expect(view.get(every.id)).toMatchObject({
      timing: { type: 'interval', minutes: 120 },
      until: '2026-10-31T06:59:00.000Z',
      ends: 'Until Oct 30 23:59',
    });
    expect(view.get(weekdays.id)!.timing).toEqual({ type: 'daily', time: '07:30', days: [1, 2, 3, 4, 5] });
    expect(view.get(daily.id)!.timing).toEqual({ type: 'daily', time: '09:00' });
  });

  it('ticks on a 30-second unref’d timer from start until close', () => {
    const timer = { unref: vi.fn() };
    const setInterval = vi.fn(() => timer) as unknown as typeof globalThis.setInterval;
    const clearInterval = vi.fn() as unknown as typeof globalThis.clearInterval;
    const clock = { now: START };
    const fire = vi.fn((): FireResult => ({ ended: { status: 'sent' } }));
    const scheduler = new Scheduler(store(), {
      fire,
      changed: () => {},
      log: () => {},
      now: () => clock.now,
      zone: () => LA,
      setInterval,
      clearInterval,
    });
    scheduler.create(reminder(), 'main');
    clock.now += 20 * MIN;
    scheduler.start();
    expect(fire).toHaveBeenCalledTimes(1); // the catch-up tick at start
    expect(setInterval).toHaveBeenCalledWith(expect.any(Function), TICK_MS);
    expect(TICK_MS).toBe(30_000);
    expect(timer.unref).toHaveBeenCalled();
    const tick = (setInterval as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![0] as () => void;
    clock.now += 15 * MIN;
    tick();
    expect(fire).toHaveBeenCalledTimes(2);
    scheduler.close();
    expect(clearInterval).toHaveBeenCalledWith(timer);
    clock.now += 15 * MIN;
    scheduler.tick();
    expect(fire).toHaveBeenCalledTimes(2);
  });

  it('keeps the newest 100 ended schedules', () => {
    const h = harness();
    const ids: string[] = [];
    for (let i = 0; i < 102; i++) {
      h.advance(1000);
      const s = h.scheduler.create(reminder({ title: `r${i}` }), 'main');
      h.scheduler.cancel(s.id);
      ids.push(s.id);
    }
    expect(h.scheduler.list()).toHaveLength(100);
    expect(h.scheduler.get(ids[0]!)).toBeUndefined();
    expect(h.repo.load()).toHaveLength(100);
  });
});

function iso(ms: number) {
  return new Date(ms).toISOString();
}
