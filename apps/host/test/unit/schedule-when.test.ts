// When a schedule runs, without a scheduler: the model's timing input checked and normalized, the next slot
// (anchored intervals; daily times on chosen weekdays across daylight-saving changes), the text the page shows, and
// the shared time helpers these use.
import { describe, expect, it } from 'vitest';
import type { Schedule, ScheduleWhen } from '../../src/schedules/types.ts';
import {
  describeEnds,
  describeWhen,
  nextSlot,
  parseWhen,
  runsPerDay,
  ScheduleError,
  type WhenInput,
} from '../../src/schedules/when.ts';
import { isoWeekday, localStamp } from '../../src/shared/time.ts';

const LA = 'America/Los_Angeles';
const NOW = Date.parse('2026-10-19T20:00:00Z'); // Mon Oct 19, 13:00 PDT
const iso = (ms: number | undefined) => (ms === undefined ? undefined : new Date(ms).toISOString());
const base: Pick<Schedule, 'createdAt' | 'zone'> = { createdAt: '2026-10-19T16:00:00.000Z', zone: LA };

describe('time helpers', () => {
  it('gives ISO weekdays and stamps with the offset', () => {
    expect(isoWeekday('2026-10-19')).toBe(1); // Monday
    expect(isoWeekday('2026-10-25')).toBe(7); // Sunday
    expect(isoWeekday('2024-02-29')).toBe(4);
    expect(localStamp(NOW, LA)).toBe('2026-10-19 13:00 UTC-07:00');
    expect(localStamp(Date.parse('2026-12-07T01:00:00Z'), 'Asia/Shanghai')).toBe('2026-12-07 09:00 UTC+08:00');
    expect(localStamp(NOW, 'UTC')).toBe('2026-10-19 20:00 UTC+00:00');
  });
});

describe('parseWhen', () => {
  const bad = (input: unknown, message: string, min?: number) => {
    const call = () => parseWhen(input as WhenInput, LA, NOW, min === undefined ? {} : { minIntervalMinutes: min });
    expect(call).toThrow(ScheduleError);
    expect(call).toThrow(message);
  };

  it('normalizes the three kinds', () => {
    expect(parseWhen({ at: '2026-10-21 09:00' }, LA, NOW)).toEqual({ type: 'once', at: '2026-10-21 09:00' });
    expect(parseWhen({ at: '2026-10-21T09:05' }, LA, NOW)).toEqual({ type: 'once', at: '2026-10-21 09:05' });
    expect(parseWhen({ everyMinutes: 15 }, LA, NOW)).toEqual({ type: 'interval', minutes: 15 });
    expect(parseWhen({ daily: ' 09:00 ' }, LA, NOW)).toEqual({ type: 'daily', time: '09:00' });
    expect(parseWhen({ daily: '09:00', days: [3, 1, 3] }, LA, NOW)).toEqual({
      type: 'daily',
      time: '09:00',
      days: [1, 3],
    });
    // All seven days is every day.
    expect(parseWhen({ daily: '09:00', days: [1, 2, 3, 4, 5, 6, 7] }, LA, NOW)).toEqual({
      type: 'daily',
      time: '09:00',
    });
    // Models send null for "not set".
    expect(parseWhen({ at: null, everyMinutes: 60, daily: null } as unknown as WhenInput, LA, NOW)).toEqual({
      type: 'interval',
      minutes: 60,
    });
    // A lower minimum (MOSE_SCHEDULE_MIN_INTERVAL, real-run acceptance only).
    expect(parseWhen({ everyMinutes: 1 }, LA, NOW, { minIntervalMinutes: 1 })).toEqual({
      type: 'interval',
      minutes: 1,
    });
  });

  it('refuses bad input with messages for the model', () => {
    bad({}, 'give one of at, everyMinutes or daily');
    bad(undefined, 'Missing when');
    bad({ at: '2026-10-21 09:00', everyMinutes: 15 }, 'only one of');
    bad({ everyMinutes: 15, days: [1] }, 'days only goes with daily');
    bad({ everyMinutes: 5 }, 'at least 15');
    bad({ everyMinutes: 15.5 }, 'whole number');
    bad({ everyMinutes: '30' }, 'whole number');
    bad({ everyMinutes: 1 }, 'at least 2', 2);
    bad({ everyMinutes: 7 * 1440 + 1 }, 'cannot exceed 7 days');
    bad({ daily: '9am' }, 'HH:MM');
    bad({ daily: '24:00' }, 'HH:MM');
    bad({ daily: '09:00', days: [0] }, '1 = Monday');
    bad({ daily: '09:00', days: [] }, '1 = Monday');
    bad({ daily: '09:00', days: [1.5] }, '1 = Monday');
    bad({ at: '2026-10-19 12:00' }, "is in the past (the user's local time is now 2026-10-19 13:00 UTC-07:00)");
    bad({ at: '2026-02-30 12:00' }, 'Invalid date or time');
    bad({ at: 'tomorrow 9am' }, 'YYYY-MM-DD HH:MM');
    bad({ at: '2027-10-21 09:00' }, 'within a year');
    expect(parseWhen({ everyMinutes: 7 * 1440 }, LA, NOW)).toEqual({ type: 'interval', minutes: 10080 });
  });
});

describe('nextSlot', () => {
  it('keeps an interval on its creation cadence, whatever the gap', () => {
    const every = { ...base, when: { type: 'interval', minutes: 15 } as ScheduleWhen };
    expect(iso(nextSlot(every, Date.parse(base.createdAt)))).toBe('2026-10-19T16:15:00.000Z');
    expect(iso(nextSlot(every, Date.parse('2026-10-19T16:15:00Z')))).toBe('2026-10-19T16:30:00.000Z');
    // Three hours of downtime later: still on the :00/:15/:30/:45 grid.
    expect(iso(nextSlot(every, Date.parse('2026-10-19T19:01:00Z')))).toBe('2026-10-19T19:15:00.000Z');
    expect(iso(nextSlot(every, Date.parse('2026-10-19T15:00:00Z')))).toBe('2026-10-19T16:15:00.000Z');
  });

  it('is the once time while it is ahead', () => {
    const once = { ...base, when: { type: 'once', at: '2026-10-21 09:00' } as ScheduleWhen };
    expect(iso(nextSlot(once, NOW))).toBe('2026-10-21T16:00:00.000Z');
    expect(nextSlot(once, Date.parse('2026-10-21T16:00:00Z'))).toBeUndefined();
    expect(iso(nextSlot(once, Number.NEGATIVE_INFINITY))).toBe('2026-10-21T16:00:00.000Z');
  });

  it('keeps a daily time at local wall time across both DST changes, on its weekdays only', () => {
    const daily = { ...base, when: { type: 'daily', time: '09:00' } as ScheduleWhen };
    const slots: string[] = [];
    let at = Date.parse('2026-10-30T17:00:00Z'); // Fri Oct 30 10:00 PDT
    for (let i = 0; i < 4; i++) {
      at = nextSlot(daily, at)!;
      slots.push(iso(at)!);
    }
    // Nov 1 the clocks fall back: 09:00 PDT (16:00Z), then 09:00 PST (17:00Z).
    expect(slots).toEqual([
      '2026-10-31T16:00:00.000Z',
      '2026-11-01T17:00:00.000Z',
      '2026-11-02T17:00:00.000Z',
      '2026-11-03T17:00:00.000Z',
    ]);
    // Mon/Wed/Sun at 08:15 across the fall-back weekend.
    const days = { ...base, when: { type: 'daily', time: '08:15', days: [1, 3, 7] } as ScheduleWhen };
    const thursday = Date.parse('2026-10-29T20:00:00Z');
    expect(iso(nextSlot(days, thursday))).toBe('2026-11-01T16:15:00.000Z'); // Sun 08:15 PST
    expect(iso(nextSlot(days, Date.parse('2026-11-01T16:15:00Z')))).toBe('2026-11-02T16:15:00.000Z'); // Mon
    expect(iso(nextSlot(days, Date.parse('2026-11-02T16:15:00Z')))).toBe('2026-11-04T16:15:00.000Z'); // Wed
    // Spring forward (Mar 8): Saturday 09:00 PST, Monday 09:00 PDT; a weekday-only schedule skips the Sunday.
    const weekdays = { ...base, when: { type: 'daily', time: '09:00', days: [1, 2, 3, 4, 5] } as ScheduleWhen };
    expect(iso(nextSlot(weekdays, Date.parse('2026-03-06T18:00:00Z')))).toBe('2026-03-09T16:00:00.000Z');
    expect(iso(nextSlot(daily, Date.parse('2026-03-07T18:00:00Z')))).toBe('2026-03-08T16:00:00.000Z');
    // A time the spring change skips runs the gap later (02:30 → 03:30 PDT).
    const skipped = { ...base, when: { type: 'daily', time: '02:30' } as ScheduleWhen };
    expect(iso(nextSlot(skipped, Date.parse('2026-03-07T12:00:00Z')))).toBe('2026-03-08T10:30:00.000Z');
  });
});

describe('describing a schedule', () => {
  it('says when in words', () => {
    expect(describeWhen({ type: 'daily', time: '09:00' }, LA, NOW)).toBe('Every day 09:00');
    expect(describeWhen({ type: 'daily', time: '09:00', days: [1, 2, 3, 4, 5] }, LA, NOW)).toBe('Weekdays 09:00');
    expect(describeWhen({ type: 'daily', time: '10:00', days: [6, 7] }, LA, NOW)).toBe('Weekends 10:00');
    expect(describeWhen({ type: 'daily', time: '07:30', days: [1, 3] }, LA, NOW)).toBe('Every Monday, Wednesday 07:30');
    expect(describeWhen({ type: 'interval', minutes: 15 }, LA, NOW)).toBe('Every 15 minutes');
    expect(describeWhen({ type: 'interval', minutes: 60 }, LA, NOW)).toBe('Every hour');
    expect(describeWhen({ type: 'interval', minutes: 120 }, LA, NOW)).toBe('Every 2 hours');
    expect(describeWhen({ type: 'interval', minutes: 2880 }, LA, NOW)).toBe('Every 2 days');
    expect(describeWhen({ type: 'once', at: '2026-10-21 09:00' }, LA, NOW)).toBe('Oct 21 09:00');
    expect(describeWhen({ type: 'once', at: '2027-01-02 09:00' }, LA, NOW)).toBe('Jan 2, 2027 09:00');
  });

  it('says how it ends', () => {
    const interval = { type: 'interval', minutes: 60 } as const;
    expect(describeEnds({ when: interval, runCount: 0 }, LA, NOW)).toBe('Until cancelled');
    expect(describeEnds({ when: interval, runCount: 1, until: '2026-10-27T06:59:00.000Z', maxRuns: 3 }, LA, NOW)).toBe(
      'Until Oct 26 23:59, 1 of 3 runs',
    );
    expect(describeEnds({ when: interval, runCount: 0, maxRuns: 1 }, LA, NOW)).toBe('0 of 1 run');
    expect(describeEnds({ when: { type: 'once', at: '2026-10-21 09:00' }, runCount: 0 }, LA, NOW)).toBe('Runs once');
  });

  it('counts runs a day for the cost line', () => {
    expect(runsPerDay({ type: 'interval', minutes: 15 })).toBe(96);
    expect(runsPerDay({ type: 'daily', time: '09:00' })).toBe(1);
    expect(runsPerDay({ type: 'daily', time: '09:00', days: [1, 2, 3, 4, 5] })).toBeCloseTo(5 / 7);
    expect(runsPerDay({ type: 'once', at: '2026-10-21 09:00' })).toBe(0);
  });
});
