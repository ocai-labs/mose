// The Goals page's wording and state: groups in order, the line under a title, the status buttons, the pushed list.
import type { GoalSummary, ScheduleView } from '@mose/protocol';
import { describe, expect, it } from 'vitest';
import { nextCheck } from '@/components/goals-page/index.tsx';
import { goalsReducer, INITIAL_GOALS } from '@/lib/connection/goals.ts';
import { goalMeta, goalPrompt, groupGoals, statusActions } from '@/lib/goals.ts';

const goal = (over: Partial<GoalSummary>): GoalSummary => ({
  id: 'g1',
  title: 'Watch',
  category: 'finance',
  status: 'active',
  scheduleIds: [],
  conversation: 'main',
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
  ...over,
});

describe('goals', () => {
  it('group in progress first and leave empty groups out', () => {
    const groups = groupGoals([goal({ id: 'a', status: 'done' }), goal({ id: 'b' }), goal({ id: 'c' })]);
    expect(groups.map(group => [group.status, group.goals.map(each => each.id)])).toEqual([
      ['active', ['b', 'c']],
      ['done', ['a']],
    ]);
  });

  it('say their category, tasks, next check and percent under the title', () => {
    const now = Date.parse('2026-12-11T08:00:00Z');
    const line = goalMeta(goal({ scheduleIds: ['s1', 's2'], percent: 40 }), '2026-12-11T09:00:00Z', 'UTC', now);
    expect(line).toMatch(/^Finance · 2 tasks · Next check .+ · 40%$/);
    expect(goalMeta(goal({ status: 'paused', scheduleIds: ['s1'] }), '2026-12-11T09:00:00Z', 'UTC', now)).toBe(
      'Finance · 1 task',
    );
  });

  it('offer pause or resume with complete and drop, which ask first; an ended goal restarts', () => {
    expect(statusActions('active').map(action => [action.status, Boolean(action.confirm)])).toEqual([
      ['paused', false],
      ['done', true],
      ['dropped', true],
    ]);
    expect(statusActions('paused')[0]?.status).toBe('active');
    expect(statusActions('dropped').map(action => action.status)).toEqual(['active']);
    expect(goalPrompt('health')).toBe('I want to set a goal about Health: ');
  });

  it('check next at the soonest run of their active tasks', () => {
    const task = (id: string, status: ScheduleView['status'], nextAt?: string) =>
      ({ id, status, ...(nextAt ? { nextAt } : {}) }) as ScheduleView;
    const schedules = [
      task('s1', 'active', '2026-12-12T09:00:00Z'),
      task('s2', 'paused', '2026-12-11T10:00:00Z'),
      task('s3', 'active', '2026-12-11T20:00:00Z'),
      task('other', 'active', '2026-12-11T09:00:00Z'),
    ];
    expect(nextCheck(goal({ scheduleIds: ['s1', 's2', 's3'] }), schedules)).toBe('2026-12-11T20:00:00Z');
  });

  it('take the list the host pushes', () => {
    const list = [goal({})];
    expect(goalsReducer(INITIAL_GOALS, { t: 'agent.goals', goals: list }).list).toBe(list);
    expect(goalsReducer(INITIAL_GOALS, { t: 'chat.topics', topics: [] })).toBe(INITIAL_GOALS);
  });
});
