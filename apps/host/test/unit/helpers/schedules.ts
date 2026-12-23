// Fakes for the schedule tests: a schedule, and runs kept in memory (ScheduleRepo).
import type { Schedule, ScheduleRepo, ScheduleRun } from '../../../src/schedules/types.ts';

export const NOW = Date.parse('2026-12-07T17:00:00Z');
export const ZONE = 'America/Los_Angeles';

export function schedule(patch: Partial<Schedule> = {}): Schedule {
  return {
    id: 's1',
    conversation: 'topic-1',
    kind: 'task',
    title: 'Domain price',
    prompt: 'Check the price of example.com',
    when: { type: 'interval', minutes: 15 },
    status: 'active',
    runCount: 0,
    createdAt: '2026-12-07T16:00:00Z',
    updatedAt: '2026-12-07T16:00:00Z',
    zone: ZONE,
    ...patch,
  };
}

export function memoryRepo(runs: ScheduleRun[] = []): ScheduleRepo & { list: ScheduleRun[] } {
  return {
    list: runs,
    load: () => [],
    save: () => {},
    remove: () => {},
    addRun: r => void runs.push(r),
    removeRun: id => {
      const index = runs.findIndex(r => r.id === id);
      if (index >= 0) runs.splice(index, 1);
    },
    endRun: (id, patch) => {
      const r = runs.find(run => run.id === id);
      if (r) Object.assign(r, patch);
    },
    runs: (id, limit) => runs.filter(r => r.scheduleId === id).slice(-limit),
    recentRuns: limit => runs.slice(-limit),
    openRuns: () => runs.filter(r => !r.status),
    runByTurn: turnId => runs.find(r => r.turnId === turnId),
  };
}
