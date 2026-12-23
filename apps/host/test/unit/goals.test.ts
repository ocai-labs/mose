// Goals (goals/goals.ts, goals/tools.ts): set up, progress, the timeline, the tasks following a status change, a task
// linked to one goal only, runs recorded, the file set aside when it does not read, and who may change a goal; the
// progress checklist, edits on the timeline, and side chats (linked, listed with their status, reporting).
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Topic } from '@mose/protocol';
import { describe, expect, it } from 'vitest';
import {
  GoalError,
  type GoalSchedules,
  Goals,
  MAX_CHECKLIST,
  MAX_GOAL_THREADS,
  MAX_LIVE_GOALS,
} from '../../src/goals/goals.ts';
import { goalTools } from '../../src/goals/tools.ts';
import type { Schedule } from '../../src/schedules/types.ts';
import type { TurnScope } from '../../src/tools/host-tool.ts';

const file = () => join(mkdtempSync(join(tmpdir(), 'mose-goals-')), 'goals.json');

function schedules(...ids: string[]) {
  const all = new Map<string, Schedule>(ids.map(id => [id, { id, title: `Task ${id}`, status: 'active' } as Schedule]));
  const control: GoalSchedules = {
    get: id => all.get(id),
    update: (id, { status }) => Object.assign(all.get(id)!, { status }),
    cancel: id => Object.assign(all.get(id)!, { status: 'cancelled' }),
  };
  return { all, control };
}

/** The side chats as chat.topics has them. */
const topic = (id: string, title: string, over: Partial<Topic> = {}): Topic => ({
  id,
  title,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
  pinned: false,
  archived: false,
  unread: false,
  busy: false,
  waiting: false,
  ...over,
});
const TOPICS = [
  topic('t-ee', 'Express Entry'),
  topic('t1', 'Fare watch', { busy: true }),
  topic('t2', 'Visa', { busy: true, waiting: true }),
  topic('t3', 'Old', { archived: true }),
  topic('t4', 'Flights', { status: 'failed' }),
];

function setup(...ids: string[]) {
  const s = schedules(...ids);
  let changes = 0;
  let clock = Date.parse('2026-12-11T08:00:00Z');
  const path = file();
  const goals = new Goals({
    file: path,
    schedules: () => s.control,
    topics: () => TOPICS,
    changed: () => changes++,
    log: () => {},
    now: () => (clock += 60_000),
  });
  return { goals, s, path, changes: () => changes };
}

const INPUT = {
  title: 'Domain price watch',
  category: 'finance' as const,
  description: { what: 'Buy example.com when it drops under $20', tracking: 'Check daily' },
};

describe('goals', () => {
  it('are set up, take progress and notes, and list newest change first', () => {
    const { goals, changes } = setup();
    const first = goals.create(INPUT, 'main');
    const second = goals.create({ ...INPUT, title: 'Express Entry' }, 't-ee');
    goals.update(first.id, { progress: 'Still $45', percent: 10, note: 'Registrar emailed back' });
    expect(goals.list().map(goal => goal.title)).toEqual(['Domain price watch', 'Express Entry']);
    expect(goals.list()[0]).toMatchObject({ latest: 'Still $45', percent: 10, status: 'active' });
    const detail = goals.detail(first.id);
    expect(detail.description.tracking).toBe('Check daily');
    expect(detail.timeline.map(event => event.kind)).toEqual(['note', 'progress', 'created']);
    expect(detail.timeline[1]!.text).toBe('Still $45 (10%)');
    expect(second.conversation).toBe('t-ee');
    expect(changes()).toBe(3);
  });

  it('are kept in goals.json, and a file that does not read is set aside', () => {
    const { goals, path } = setup();
    const goal = goals.create(INPUT, 'main');
    const again = new Goals({ file: path, schedules: () => schedules().control, changed: () => {}, log: () => {} });
    expect(again.get(goal.id)?.description.what).toContain('example.com');
    writeFileSync(path, '{ not json');
    const logs: string[] = [];
    const broken = new Goals({
      file: path,
      schedules: () => schedules().control,
      changed: () => {},
      log: l => logs.push(l),
    });
    expect(broken.list()).toEqual([]);
    expect(logs[0]).toMatch(/set aside/);
    expect(readFileSync(path, 'utf8')).toBe('{ not json');
  });

  it('refuse an empty outcome and more than the live limit', () => {
    const { goals } = setup();
    expect(() => goals.create({ ...INPUT, description: { what: '  ' } }, 'main')).toThrow(GoalError);
    for (let i = 0; i < MAX_LIVE_GOALS; i++) goals.create(INPUT, 'main');
    expect(() => goals.create(INPUT, 'main')).toThrow(/already/);
    goals.setStatus(goals.list()[0]!.id, 'done', 'user');
    expect(() => goals.create(INPUT, 'main')).not.toThrow();
  });

  it('take their tasks along: pause pauses the active ones, resume brings back only those, done cancels', () => {
    const { goals, s } = setup('s1', 's2', 's3');
    const goal = goals.create(INPUT, 'main');
    for (const id of ['s1', 's2', 's3']) goals.link(goal.id, id);
    s.all.get('s2')!.status = 'paused';
    goals.setStatus(goal.id, 'paused', 'user');
    expect([...s.all.values()].map(each => each.status)).toEqual(['paused', 'paused', 'paused']);
    goals.setStatus(goal.id, 'active', 'user');
    expect([...s.all.values()].map(each => each.status)).toEqual(['active', 'paused', 'active']);
    goals.setStatus(goal.id, 'done', 'agent');
    expect([...s.all.values()].map(each => each.status)).toEqual(['cancelled', 'cancelled', 'cancelled']);
    expect(goals.detail(goal.id).timeline[0]!.text).toBe('Completed by the agent; tasks: Task s1, Task s2, Task s3');
  });

  it('link a task to one goal only, and record its runs (not the skipped ones)', () => {
    const { goals } = setup('s1');
    const a = goals.create(INPUT, 'main');
    const b = goals.create({ ...INPUT, title: 'Other' }, 'main');
    goals.link(a.id, 's1');
    goals.link(b.id, 's1');
    expect(goals.get(a.id)!.scheduleIds).toEqual([]);
    goals.runEnded('s1', 'done', 'Price is $38 today');
    goals.runEnded('s1', 'skipped', 'Not yet');
    const timeline = goals.detail(b.id).timeline;
    expect(timeline[0]).toMatchObject({ kind: 'run', text: 'Task s1: Price is $38 today', status: 'done' });
    expect(timeline.filter(event => event.kind === 'run')).toHaveLength(1);
    expect(() => goals.link(a.id, 'nope')).toThrow(/No schedule/);
  });
});

describe('goal detail', () => {
  it('keeps the progress checklist, and says how many steps are done when no line came with it', () => {
    const { goals } = setup();
    const goal = goals.create(INPUT, 'main');
    goals.update(goal.id, {
      checklist: [
        { text: 'Set the alert', done: true },
        { text: '  ', done: false },
        { text: 'Buy it', done: false },
      ],
    });
    expect(goals.detail(goal.id).progress).toMatchObject({
      text: '1 of 2 steps done',
      checklist: [
        { text: 'Set the alert', done: true },
        { text: 'Buy it', done: false },
      ],
    });
    // A line and a percent later keep the checklist; a new checklist replaces it.
    goals.update(goal.id, { progress: 'Down to $30', percent: 60 });
    expect(goals.detail(goal.id).progress).toMatchObject({ text: 'Down to $30', percent: 60 });
    expect(goals.detail(goal.id).progress?.checklist).toHaveLength(2);
    const many = Array.from({ length: MAX_CHECKLIST + 5 }, (_, n) => ({ text: `Step ${n}`, done: false }));
    goals.update(goal.id, { checklist: many });
    expect(goals.detail(goal.id).progress?.checklist).toHaveLength(MAX_CHECKLIST);
    expect(goals.list()[0]).toMatchObject({ latest: 'Down to $30', percent: 60 });
  });

  it('records a change of title or description as an edit, naming what changed', () => {
    const { goals } = setup();
    const goal = goals.create(INPUT, 'main');
    goals.update(goal.id, { title: 'Domain price watch', description: { tracking: 'Check daily' } });
    expect(goals.detail(goal.id).timeline.map(event => event.kind)).toEqual(['created']);
    goals.update(goal.id, { title: 'Domain watch', description: { why: 'For the blog', tracking: 'Weekly' } });
    expect(goals.detail(goal.id).timeline[0]).toMatchObject({ kind: 'edit', text: 'Updated title, why, tracking' });
  });

  it('keeps the side chat it was set in, links others, lists them with their status, and drops gone ones', () => {
    const { goals } = setup();
    const goal = goals.create(INPUT, 't-ee');
    expect(goals.create(INPUT, 'main').threadIds).toBeUndefined();
    goals.linkTopic(goal.id, 't1');
    goals.linkTopic(goal.id, 't1');
    goals.linkTopic(goal.id, 't2');
    goals.linkTopic(goal.id, 't3');
    expect(goals.detail(goal.id).threads).toEqual([
      { conversation: 't-ee', title: 'Express Entry', status: 'idle' },
      { conversation: 't1', title: 'Fare watch', status: 'running' },
      { conversation: 't2', title: 'Visa', status: 'needs_user' },
      { conversation: 't3', title: 'Old', status: 'archived' },
    ]);
    expect(goals.detail(goal.id).timeline[2]).toMatchObject({
      kind: 'link',
      text: 'Linked side chat “Fare watch”',
      conversation: 't1',
    });
    expect(() => goals.linkTopic(goal.id, 'main')).toThrow(GoalError);
    expect(() => goals.linkTopic(goal.id, 'gone')).toThrow(/Only a side chat/);
    // A host that says the side chat's status (chat.topics) is taken at its word.
    goals.linkTopic(goal.id, 't4');
    expect(goals.detail(goal.id).threads?.at(-1)).toEqual({ conversation: 't4', title: 'Flights', status: 'failed' });
    goals.get(goal.id)!.threadIds!.pop();
    goals.get(goal.id)!.threadIds!.push('gone');
    expect(goals.detail(goal.id).threads?.map(thread => thread.conversation)).toEqual(['t-ee', 't1', 't2', 't3']);
    goals.get(goal.id)!.threadIds = Array.from({ length: MAX_GOAL_THREADS }, (_, n) => `x${n}`);
    expect(() => goals.linkTopic(goal.id, 't1')).toThrow(/at most/);
  });

  it('records what a side chat finished while the user was away on each live goal that keeps it', () => {
    const { goals } = setup();
    const live = goals.create(INPUT, 't-ee');
    const ended = goals.create({ ...INPUT, title: 'Old' }, 't-ee');
    goals.setStatus(ended.id, 'done', 'user');
    goals.topicReport('t-ee', { review: 'seen', summary: 'Seen already' });
    goals.topicReport('t-ee', undefined);
    goals.topicReport('t-ee', { review: 'pending', summary: 'Submitted the profile; ITA expected next draw.' });
    goals.topicReport('t1', { review: 'pending', summary: 'Nothing to do with a goal' });
    expect(goals.detail(live.id).timeline[0]).toMatchObject({
      kind: 'thread',
      text: 'Express Entry: Submitted the profile; ITA expected next draw.',
      conversation: 't-ee',
      status: 'done',
    });
    expect(goals.detail(live.id).timeline.filter(event => event.kind === 'thread')).toHaveLength(1);
    expect(goals.detail(ended.id).timeline.some(event => event.kind === 'thread')).toBe(false);
  });
});

describe('the goal tools', () => {
  const scope = (over: Partial<TurnScope> = {}) => ({
    scope: { conversation: 't1', startedBy: 'user', ...over } as TurnScope,
  });
  const tool = (goals: Goals, name: string) => goalTools(goals).find(each => each.name === name)!;
  const text = (outcome: { content: { type: string; text?: string }[] }) => JSON.parse(outcome.content[0]!.text!);

  it('set a goal up in the user’s turn, in that conversation', async () => {
    const { goals } = setup();
    const out = text(
      await tool(goals, 'goal_create').execute(
        { ...INPUT.description, title: 'Watch', category: 'finance' },
        scope() as never,
      ),
    );
    expect(out).toMatchObject({ created: true, title: 'Watch', status: 'active' });
    expect(goals.get(out.goalId)?.conversation).toBe('t1');
  });

  it('let a scheduled run write progress, but not set up, link or change a goal', async () => {
    const { goals } = setup('s1');
    const goal = goals.create(INPUT, 'main');
    const run = scope({ startedBy: 'host', origin: { kind: 'schedule', scheduleId: 's1', runId: 'r1' } });
    await expect(
      tool(goals, 'goal_create').execute({ title: 'x', category: 'other', what: 'y' }, run as never),
    ).rejects.toThrow(/own message/);
    await expect(tool(goals, 'goal_link').execute({ goalId: goal.id, scheduleId: 's1' }, run as never)).rejects.toThrow(
      /own message/,
    );
    await expect(tool(goals, 'goal_update').execute({ goalId: goal.id, status: 'done' }, run as never)).rejects.toThrow(
      /own message/,
    );
    await tool(goals, 'goal_update').execute({ goalId: goal.id, progress: 'Now $30', percent: 40 }, run as never);
    expect(goals.list()[0]).toMatchObject({ latest: 'Now $30', percent: 40 });
  });

  it('link the side chat the turn runs in, and take a checklist with the progress', async () => {
    const { goals } = setup('s1');
    const goal = goals.create(INPUT, 'main');
    const out = text(await tool(goals, 'goal_link').execute({ goalId: goal.id, sideChat: true }, scope() as never));
    expect(out).toMatchObject({ linked: true, sideChats: ['t1'] });
    await expect(
      tool(goals, 'goal_link').execute({ goalId: goal.id, scheduleId: 's1', sideChat: true }, scope() as never),
    ).rejects.toThrow(/either/);
    await expect(tool(goals, 'goal_link').execute({ goalId: goal.id }, scope() as never)).rejects.toThrow(/either/);
    await tool(goals, 'goal_update').execute(
      { goalId: goal.id, progress: 'Halfway', checklist: [{ text: 'Alert set', done: true }] },
      scope() as never,
    );
    expect(goals.detail(goal.id).progress).toMatchObject({
      text: 'Halfway',
      checklist: [{ text: 'Alert set', done: true }],
    });
  });

  it('read one goal in full, and keep a note on its timeline from any turn', async () => {
    const { goals, s } = setup('s1', 's2');
    Object.assign(s.all.get('s1')!, { kind: 'task', nextAt: '2026-12-12T01:00:00Z', lastResult: 'Still $30' });
    const goal = goals.create(INPUT, 'main');
    goals.link(goal.id, 's1');
    goals.link(goal.id, 's2');
    s.all.delete('s2');
    goals.update(goal.id, { progress: 'Now $30', percent: 40 });
    const run = scope({ startedBy: 'host', origin: { kind: 'schedule', scheduleId: 's1', runId: 'r1' } });
    const logged = text(
      await tool(goals, 'goal_log').execute(
        { goalId: goal.id, text: 'The user raised the limit to $25' },
        run as never,
      ),
    );
    expect(logged).toMatchObject({ logged: true, goalId: goal.id, progress: 'Now $30' });
    const out = text(await tool(goals, 'goal_get').execute({ goalId: goal.id }, scope() as never));
    expect(out).toMatchObject({
      goalId: goal.id,
      title: 'Domain price watch',
      status: 'active',
      description: { what: 'Buy example.com when it drops under $20', tracking: 'Check daily' },
      progress: { text: 'Now $30', percent: 40 },
      schedules: [{ scheduleId: 's1', title: 'Task s1', kind: 'task', status: 'active', lastResult: 'Still $30' }],
    });
    expect(out.schedules[0].nextRunLocal).toMatch(/^2026-12-1[12] \d\d:00 UTC/);
    expect(out.recent[0]).toMatchObject({ kind: 'note', text: 'The user raised the limit to $25' });
    expect(out.recent.at(-1)).toMatchObject({ kind: 'created' });
    await expect(tool(goals, 'goal_get').execute({ goalId: 'goal_nope' }, scope() as never)).rejects.toThrow();
    await expect(
      tool(goals, 'goal_log').execute({ goalId: 'goal_nope', text: 'x' }, scope() as never),
    ).rejects.toThrow();
  });
});
