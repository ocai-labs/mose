// The right panel: Activity grouped by day with its rows opening their conversation, the takeover log, Upcoming
// with the morning review and the schedule dialog's actions, Identity, and the panel's header and tabs.
import type { ActivityEntry, HeartbeatView, Identity, ReviewState, ScheduleView, Takeover } from '@mose/protocol';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { ActivityList, ActivityRow } from '@/components/agent-panel/activity.tsx';
import { HeartbeatDetails } from '@/components/agent-panel/heartbeat-dialog.tsx';
import { IdentityView } from '@/components/agent-panel/identity.tsx';
import { AgentPanel } from '@/components/agent-panel/index.tsx';
import {
  ScheduleActions,
  ScheduleDetails,
  type ScheduleDetailsProps,
} from '@/components/agent-panel/schedule-dialog.tsx';
import { TakeoverList } from '@/components/agent-panel/takeovers.tsx';
import { DesktopNoticesButton, reviewLine, UpcomingList } from '@/components/agent-panel/upcoming.tsx';
import { AgentButton, PanelButton, type PanelToggle } from '@/components/chat-view/index.tsx';
import { AlertDialogAction } from '@/components/ui/alert-dialog';
import { activityLine, activityTime, activityTitle, groupByDay, takeoverLength } from '@/lib/chat/activity.ts';
import {
  groupSchedules,
  isOnce,
  scheduleEnds,
  scheduleLine,
  schedulePlan,
  scheduleWhen,
  whenLabel,
} from '@/lib/chat/schedule.ts';
import { AppContext } from '@/lib/connection/context.ts';
import { Session } from '@/lib/connection/session.ts';
import type { DesktopState } from '@/lib/desktop-notices.ts';
import { setLocale } from '@/lib/i18n.ts';
import { type FakeSocket, fakeTransport, settle, topicOf, turnOf } from './helpers.tsx';

afterEach(() => setLocale('en'));

const zone = 'UTC';
/** Intl may put a narrow no-break space before AM/PM: compared as plain spaces. */
const plain = (text: string) => text.replace(/\s/g, ' ');
/** Noon on Monday 7 December 2026, UTC. */
const now = Date.parse('2026-12-07T12:00:00Z');

const entry = (id: string, change: Partial<ActivityEntry> = {}): ActivityEntry => ({
  id,
  conversation: 'topic-1',
  kind: 'run',
  title: 'Interview questions',
  summary: 'Three new questions.',
  at: '2026-12-07T08:00:00Z',
  status: 'done',
  kept: true,
  ...change,
});

const schedule = (id: string, change: Partial<ScheduleView> = {}): ScheduleView => ({
  id,
  conversation: 'topic-1',
  title: `Schedule ${id}`,
  kind: 'task',
  status: 'active',
  text: 'Check the page.',
  when: 'Every 15 minutes',
  ends: 'No end',
  runCount: 0,
  ...change,
});

type Element = ReactElement<Record<string, unknown>>;
type Component = (props: any) => ReactNode;

/**
 * Every element in a tree as written (nothing rendered), looking inside props (children, render). The components in
 * `expand` have no hooks and are called to see what they return; the rest stay as elements.
 */
function* elements(node: unknown, expand: readonly Component[] = []): Generator<Element> {
  if (Array.isArray(node)) {
    for (const child of node) yield* elements(child, expand);
    return;
  }
  if (!isValidElement(node)) return;
  const element = node as Element;
  if (expand.includes(element.type as Component)) {
    yield* elements((element.type as Component)(element.props), expand);
    return;
  }
  yield element;
  for (const value of Object.values(element.props))
    if (value && typeof value === 'object') yield* elements(value, expand);
}

/** Clicks an element found in a tree: calls its onClick. */
function click(element: Element | undefined): void {
  const onClick = element?.props.onClick;
  if (typeof onClick !== 'function') throw new Error('nothing to click');
  onClick();
}

/** The text an element holds, as written. */
function textOf(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (!isValidElement(node)) return '';
  return textOf((node.props as { children?: unknown }).children);
}

describe('Activity wording', () => {
  it('groups entries by day in their order, Today and Yesterday by name', () => {
    const entries = [
      entry('a', { at: '2026-12-07T09:00:00Z' }),
      entry('b', { at: '2026-12-07T01:00:00Z' }),
      entry('c', { at: '2026-12-06T22:00:00Z' }),
      entry('d', { at: '2026-12-01T10:00:00Z' }),
      entry('e', { at: '2025-11-30T10:00:00Z' }),
    ];
    const days = groupByDay(entries, zone, now);
    expect(days.map(day => [day.label, day.items.map(item => item.id).join('')])).toEqual([
      ['Today', 'ab'],
      ['Yesterday', 'c'],
      ['December 1', 'd'],
      ['November 30, 2025', 'e'],
    ]);
    // An unreadable time stays with the day before it, or goes under Recent first.
    expect(groupByDay([entry('x', { at: 'soon' }), entry('y')], zone, now).map(day => day.label)).toEqual([
      'Recent',
      'Today',
    ]);
    expect(groupByDay([], zone, now)).toEqual([]);
  });

  it('says how an entry ended with its summary on one line, and what a review did', () => {
    expect(activityLine(entry('a', { summary: '  Three new\n questions. ' }))).toBe('Done · Three new questions.');
    expect(activityLine(entry('a', { status: 'needs_user', summary: '' }))).toBe('Needs you');
    expect(activityLine(entry('a', { status: 'interrupted' }))).toBe('Interrupted · Three new questions.');
    const review = entry('r', { kind: 'review', conversation: 'main', title: '', summary: '' });
    expect(activityLine({ ...review, status: 'quiet', count: 3 })).toBe('Quiet · 3 items');
    expect(activityLine({ ...review, status: 'quiet', count: 1 })).toBe('Quiet · 1 item');
    expect(activityLine({ ...review, status: 'said', summary: 'LC 480 notes are in Interviews.' })).toBe(
      'Said · LC 480 notes are in Interviews.',
    );
    expect(activityTitle(review)).toBe('Morning review');
    expect(activityTitle(entry('a', { title: ' ', conversation: 'main' }))).toBe('Main chat');
    expect(activityTitle(entry('a', { title: ' ' }))).toBe('Side chat');
  });

  it('reads in Chinese', () => {
    setLocale('zh');
    expect(activityLine(entry('r', { kind: 'review', status: 'quiet', count: 2 }))).toBe('没说话 · 2 条');
    expect(groupByDay([entry('a')], zone, now)[0]?.label).toBe('今天');
  });

  it('measures a takeover', () => {
    const took = '2026-12-07T08:00:00Z';
    expect(takeoverLength({ tookOverAt: took })).toBeUndefined();
    expect(takeoverLength({ tookOverAt: took, returnedAt: '2026-12-07T08:00:20Z' })).toBe('Under 1 min');
    expect(takeoverLength({ tookOverAt: took, returnedAt: '2026-12-07T08:05:00Z' })).toBe('5 min');
    expect(takeoverLength({ tookOverAt: took, returnedAt: '2026-12-07T09:20:00Z' })).toBe('1 h 20 min');
    expect(takeoverLength({ tookOverAt: took, returnedAt: '2026-12-07T10:00:00Z' })).toBe('2 h');
  });
});

describe('the Activity tab', () => {
  const topics = [topicOf('topic-1', { title: 'Interviews' })];

  it('has a hint while empty', () => {
    const html = renderToStaticMarkup(<ActivityList entries={[]} topics={topics} onOpen={() => {}} />);
    expect(html).toContain('Nothing yet.');
  });

  it('shows a row per entry under its day, with title, line and time', () => {
    const entries = [
      entry('a', { review: 'pending' }),
      entry('r', { kind: 'review', conversation: 'main', status: 'quiet', count: 2, at: '2026-12-06T07:00:00Z' }),
    ];
    const html = renderToStaticMarkup(
      <ActivityList entries={entries} topics={topics} onOpen={() => {}} zone={zone} now={now} />,
    );
    expect(html).toContain('>Today</h3>');
    expect(html).toContain('>Yesterday</h3>');
    expect(html).toContain('Interview questions');
    expect(html).toContain('Done · Three new questions.');
    expect(html).toMatch(/8:00\sAM · For the morning review/);
    expect(html).toContain('Morning review');
    expect(html).toContain('Quiet · 2 items');
  });

  it("opens a topic's row with session.open, and leaves a deleted topic's row alone", () => {
    const session = new Session(fakeTransport().transport);
    const open = vi.spyOn(session, 'open');
    const entries = [
      entry('a'),
      entry('gone', { conversation: 'topic-deleted' }),
      entry('m', { conversation: 'main' }),
    ];
    const tree = ActivityList({ entries, topics, onOpen: conversation => session.open(conversation), zone, now });
    const rows = [...elements(tree)].filter(element => element.type === ActivityRow);
    expect(rows.map(row => (row.props.entry as ActivityEntry).id)).toEqual(['a', 'gone', 'm']);
    const buttons = rows.map(row => [...elements(row, [ActivityRow])].find(element => element.type === 'button'));
    expect(buttons[1]).toBeUndefined();
    click(buttons[0]);
    expect(open).toHaveBeenCalledWith('topic-1');
    expect(session.store.get().current).toBe('topic-1');
    click(buttons[2]);
    expect(open).toHaveBeenLastCalledWith('main');
  });
});

describe('the Takeovers tab', () => {
  it('has a hint while empty', () => {
    const html = renderToStaticMarkup(<TakeoverList takeovers={[]} topics={[]} />);
    expect(html).toContain('Takeover log');
    expect(html).toContain('When the agent needs you to sign in or decide something');
  });

  it('says why and when each came back, newest first as the host sends them', () => {
    // A day after them: an older handback shows its date rather than its weekday.
    vi.useFakeTimers({ now: new Date('2026-12-08T12:00:00Z'), toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const takeovers: Takeover[] = [
      { tookOverAt: '2026-12-07T11:00:00Z' },
      { tookOverAt: '2026-12-07T08:00:00Z', returnedAt: '2026-12-07T08:05:00Z', conversation: 'topic-1' },
      { tookOverAt: '2026-12-06T08:00:00Z', returnedAt: '2026-12-06T08:01:00Z', conversation: 'main' },
    ];
    const html = renderToStaticMarkup(
      <TakeoverList takeovers={takeovers} topics={[topicOf('topic-1', { title: 'Interviews' })]} zone={zone} />,
    );
    expect(html.match(/Took over the browser</g)).toHaveLength(3);
    expect(html).toContain('You took over the browser yourself');
    expect(html).toContain('Still with you');
    expect(html).toContain('For Interviews');
    expect(html).toContain('For the main chat');
    expect(html).toMatch(/Handed back · \S+ 8:05\sAM/);
    expect(html.indexOf('Still with you')).toBeLessThan(html.indexOf('For Interviews'));
  });
});

describe('Upcoming wording', () => {
  it('groups live schedules by kind and keeps the five latest ended', () => {
    const list = [
      schedule('r1', { kind: 'reminder' }),
      schedule('t1'),
      schedule('t2', { status: 'paused' }),
      ...['d1', 'd2', 'd3', 'd4', 'd5', 'd6'].map(id => schedule(id, { status: id === 'd2' ? 'cancelled' : 'done' })),
    ];
    const groups = groupSchedules(list);
    expect(groups.reminders.map(s => s.id)).toEqual(['r1']);
    expect(groups.tasks.map(s => s.id)).toEqual(['t1', 't2']);
    expect(groups.ended.map(s => s.id)).toEqual(['d1', 'd2', 'd3', 'd4', 'd5']);
    expect(groupSchedules([])).toEqual({ reminders: [], tasks: [], ended: [] });
  });

  it("says what a schedule is doing, in the host's words from a host that sends no timing", () => {
    expect(scheduleLine(schedule('t'), zone, now)).toBe('Every 15 minutes');
    expect(scheduleLine(schedule('t', { running: true }), zone, now)).toBe('Running…');
    expect(scheduleLine(schedule('t', { status: 'paused' }), zone, now)).toBe('Paused · Every 15 minutes');
    const reminder = schedule('r', { kind: 'reminder', when: 'Once', nextAt: '2026-12-08T09:00:00Z' });
    expect(plain(scheduleLine(reminder, zone, now))).toBe('Tomorrow 9:00 AM');
    expect(plain(scheduleLine(schedule('d', { status: 'done', lastRunAt: '2026-12-06T21:30:00Z' }), zone, now))).toBe(
      'Ended · Last Yesterday 9:30 PM',
    );
    expect(scheduleLine(schedule('c', { status: 'cancelled' }), zone, now)).toBe('Cancelled');
    expect(plain(whenLabel('2026-12-07T09:00:00Z', zone, now))).toBe('Today 9:00 AM');
    expect(plain(whenLabel('2027-01-02T09:00:00Z', zone, now))).toBe('Jan 2, 2027 9:00 AM');
    expect(whenLabel('later', zone, now)).toBe('');
    expect(schedulePlan(schedule('t', { runCount: 3, maxRuns: 5 }))).toBe('Every 15 minutes · No end · Ran 3/5 times');
    expect(schedulePlan(schedule('t', { runCount: 1 }))).toBe('Every 15 minutes · No end · Ran 1 time');
  });

  // Seen in a real run: a one-off task due at 18:11 in Los Angeles read 'Dec 7 18:11' (the host's words) while the rows
  // around it read 'Next Today 6:04 PM'. Timings are worded on the page, from `timing`, in its language.
  describe('timing', () => {
    const la = 'America/Los_Angeles';
    /** 5 PM on Monday 7 December 2026 in Los Angeles. */
    const evening = Date.parse('2026-12-08T01:00:00Z');
    /** The host's English stays as it was sent: these show it is not what the page says. */
    const host = { when: 'Dec 7 18:11', ends: 'Runs once' };
    const once = (change: Partial<ScheduleView> = {}) =>
      schedule('o', { ...host, timing: { type: 'once', at: '2026-12-08T02:11:00.000Z' }, ...change });
    const daily = (days?: number[], change: Partial<ScheduleView> = {}) =>
      schedule('d', {
        when: 'Every day 09:00',
        ends: 'Until cancelled',
        timing: { type: 'daily', time: '09:00', ...(days ? { days } : {}) },
        ...change,
      });
    const every = (minutes: number) =>
      schedule('i', { when: 'host', ends: 'host', timing: { type: 'interval', minutes } });

    it("says a one-off's time the way the other rows do, in the page language", () => {
      expect(isOnce(once())).toBe(true);
      expect(isOnce(daily())).toBe(false);
      expect(isOnce(schedule('t'))).toBe(false);
      const due = once({ nextAt: '2026-12-08T02:11:00.000Z' });
      expect(plain(scheduleLine(due, la, evening))).toBe('Today 6:11 PM');
      expect(plain(scheduleLine(once({ kind: 'reminder' }), la, evening))).toBe('Today 6:11 PM');
      expect(plain(scheduleLine(once({ timing: { type: 'once', at: '2026-12-09T02:11:00Z' } }), la, evening))).toBe(
        'Tomorrow 6:11 PM',
      );
      // Paused or ended, the host sends no nextAt: the timing still has the time.
      expect(plain(scheduleLine(once({ status: 'paused' }), la, evening))).toBe('Paused · Today 6:11 PM');
      expect(plain(schedulePlan(due, la, evening))).toBe('Today 6:11 PM · Runs once');
      // Skipped and retried later: the row says when it is due now.
      const putOff = once({ nextAt: '2026-12-08T02:16:00.000Z' });
      expect(plain(scheduleLine(putOff, la, evening))).toBe('Today 6:16 PM');
      expect(plain(schedulePlan(once({ status: 'done', runCount: 1 }), la, evening))).toBe(
        'Today 6:11 PM · Runs once · Ran 1 time',
      );
      setLocale('zh');
      expect(scheduleLine(due, la, evening)).toBe('今天 18:11');
      expect(scheduleLine(once({ status: 'paused' }), la, evening)).toBe('已暂停 · 今天 18:11');
      expect(schedulePlan(due, la, evening)).toBe('今天 18:11 · 只跑一次');
    });

    it('words every interval and every set of days, with clock times like the rest of the panel', () => {
      expect(scheduleWhen(every(1))).toBe('Every minute');
      expect(scheduleWhen(every(2))).toBe('Every 2 minutes');
      expect(scheduleWhen(every(60))).toBe('Every hour');
      expect(scheduleWhen(every(120))).toBe('Every 2 hours');
      expect(scheduleWhen(every(1440))).toBe('Every day');
      expect(scheduleWhen(every(2880))).toBe('Every 2 days');
      expect(plain(scheduleWhen(daily()))).toBe('Every day 9:00 AM');
      expect(plain(scheduleWhen(daily([1, 2, 3, 4, 5, 6, 7])))).toBe('Every day 9:00 AM');
      expect(plain(scheduleWhen(daily([1, 2, 3, 4, 5])))).toBe('Weekdays 9:00 AM');
      expect(plain(scheduleWhen(daily([7, 6])))).toBe('Weekends 9:00 AM');
      expect(plain(scheduleWhen(daily([3, 1, 5])))).toBe('Every Mon, Wed, Fri 9:00 AM');
      expect(plain(scheduleWhen(daily([1], { timing: { type: 'daily', time: '18:30', days: [1] } })))).toBe(
        'Every Mon 6:30 PM',
      );
      // The row of an active task says the same.
      expect(plain(scheduleLine(daily([1, 2, 3, 4, 5]), la, evening))).toBe('Weekdays 9:00 AM');
      setLocale('zh');
      expect(scheduleWhen(every(2))).toBe('每 2 分钟');
      expect(scheduleWhen(every(60))).toBe('每小时');
      expect(scheduleWhen(every(2880))).toBe('每 2 天');
      expect(scheduleWhen(daily())).toBe('每天 9:00');
      expect(scheduleWhen(daily([1, 2, 3, 4, 5]))).toBe('工作日 9:00');
      expect(scheduleWhen(daily([6, 7]))).toBe('周末 9:00');
      expect(scheduleWhen(daily([1, 3]))).toBe('每周一、三 9:00');
      // Hours as clockTime writes them in Chinese: 24-hour, no leading zero.
      expect(scheduleWhen(daily([1], { timing: { type: 'daily', time: '18:30', days: [1] } }))).toBe('每周一 18:30');
    });

    it('says how it ends from the until and the run limit', () => {
      expect(scheduleEnds(daily(), la, evening)).toBe('Until cancelled');
      expect(scheduleEnds(once(), la, evening)).toBe('Runs once');
      const limited = daily(undefined, { maxRuns: 5, runCount: 2 });
      expect(scheduleEnds(limited, la, evening)).toBe('2 of 5 runs');
      expect(scheduleEnds(daily(undefined, { maxRuns: 1, runCount: 0 }), la, evening)).toBe('0 of 1 run');
      const until = daily(undefined, { until: '2026-12-09T07:59:00.000Z', maxRuns: 5, runCount: 2 });
      expect(plain(scheduleEnds(until, la, evening))).toBe('Until Tomorrow 11:59 PM · 2 of 5 runs');
      // The plan counts runs once: the limit is in the ends.
      expect(plain(schedulePlan(limited, la, evening))).toBe('Every day 9:00 AM · 2 of 5 runs');
      expect(plain(schedulePlan(daily(undefined, { runCount: 3 }), la, evening))).toBe(
        'Every day 9:00 AM · Until cancelled · Ran 3 times',
      );
      // Without timing, the host's words.
      expect(scheduleEnds(schedule('t'))).toBe('No end');
      setLocale('zh');
      expect(scheduleEnds(daily(), la, evening)).toBe('直到取消');
      expect(scheduleEnds(limited, la, evening)).toBe('已运行 2/5 次');
      expect(scheduleEnds(until, la, evening)).toBe('直到 明天 23:59 · 已运行 2/5 次');
    });
  });

  it('says when the morning review runs, in quiet hours, and what waits for it', () => {
    const review: ReviewState = { nextAt: '2026-12-08T07:00:00Z', quiet: false, pending: 0 };
    expect(plain(reviewLine(review, zone, now))).toBe('Next Tomorrow 7:00 AM');
    expect(plain(reviewLine({ ...review, quiet: true, pending: 2 }, zone, now))).toBe(
      'Quiet hours · Next Tomorrow 7:00 AM · 2 items waiting',
    );
    expect(reviewLine({ quiet: false, pending: 1 }, zone, now)).toBe('Not scheduled · 1 item waiting');
  });

  it('says the review is due once its time has passed, and Running… while it runs', () => {
    const due: ReviewState = { nextAt: '2026-12-07T07:00:00Z', quiet: false, pending: 2 };
    expect(reviewLine(due, zone, now)).toBe('Due · waiting for the main chat · 2 items waiting');
    // Due at this very minute already counts; a minute later it is still next.
    expect(reviewLine({ ...due, nextAt: '2026-12-07T12:00:00Z' }, zone, now)).toMatch(/^Due/);
    expect(reviewLine({ ...due, nextAt: '2026-12-07T12:01:00Z' }, zone, now)).toMatch(/^Next Today/);
    expect(reviewLine({ ...due, running: true }, zone, now)).toBe('Running…');
    setLocale('zh');
    expect(reviewLine(due, zone, now)).toBe('到时间了 · 等主聊天空下来 · 2 条待回顾');
  });

  it('writes times the same way as Activity, in the page language', () => {
    expect(plain(whenLabel('2026-12-07T14:05:00Z', zone, now))).toBe(
      `Today ${plain(activityTime('2026-12-07T14:05:00Z', zone))}`,
    );
    setLocale('zh');
    expect(whenLabel('2026-12-07T14:05:00Z', zone, now)).toBe('今天 14:05');
    expect(activityTime('2026-12-07T14:05:00Z', zone)).toBe('14:05');
  });

  it("names main in the page's language where the host wrote its English name", () => {
    setLocale('zh');
    expect(activityTitle(entry('m', { conversation: 'main', title: 'Main chat' }))).toBe('主聊天');
    expect(activityTitle(entry('m', { conversation: 'main', title: 'Plan the week' }))).toBe('Plan the week');
    expect(activityTitle(entry('t', { title: 'Main chat' }))).toBe('Main chat');
  });
});

describe('the Upcoming tab', () => {
  it('has a hint while nothing is scheduled', () => {
    const html = renderToStaticMarkup(<UpcomingList schedules={[]} review={undefined} onSelect={() => {}} />);
    expect(html).toContain('Nothing scheduled.');
    expect(html).not.toContain('Morning review');
  });

  it('lists reminders, tasks with the morning review, and ended ones; a moon while quiet', () => {
    const list = [
      schedule('r1', { kind: 'reminder', title: 'Drink water', nextAt: '2026-12-07T14:00:00Z' }),
      schedule('t1', { title: 'Watch prices', running: true }),
      schedule('d1', { title: 'Old check', status: 'done' }),
    ];
    const review: ReviewState = { nextAt: '2026-12-08T07:00:00Z', quiet: true, pending: 0 };
    const html = renderToStaticMarkup(
      <UpcomingList schedules={list} review={review} onSelect={() => {}} zone={zone} now={now} />,
    );
    const order = [
      '>Reminders<',
      'Drink water',
      'Today 2:00 PM',
      '>Scheduled tasks<',
      'Morning review',
      'Watch prices',
    ];
    const at = order.map(text => plain(html).indexOf(text));
    expect(at.every(index => index >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(html).toContain('>Ended<');
    expect(html).toContain('Old check');
    expect(html).toContain('aria-label="Quiet hours"');
    expect(html).toContain('Running…');
    expect(html).not.toContain('Nothing scheduled.');
  });

  it('shows the review due, or running with a spinner instead of its icon', () => {
    const render = (review: ReviewState) =>
      renderToStaticMarkup(<UpcomingList schedules={[]} review={review} onSelect={() => {}} zone={zone} now={now} />);
    const due = render({ nextAt: '2026-12-07T07:00:00Z', quiet: true, pending: 0 });
    expect(due).toContain('Due · waiting for the main chat');
    expect(due).not.toContain('aria-label="Quiet hours"');
    const running = render({ nextAt: '2026-12-07T07:00:00Z', quiet: false, pending: 1, running: true });
    expect(running).toContain('Running…');
    expect(running).toContain('data-slot="spinner"');
  });

  it('offers desktop notifications until they are on, and says where they are blocked', () => {
    const enable = vi.fn();
    const button = (state: DesktopState) =>
      renderToStaticMarkup(<DesktopNoticesButton state={state} onEnable={enable} />);
    expect(button('ask')).toContain('Send desktop notifications when due');
    expect(button('blocked')).toContain('Desktop notifications are blocked in the browser settings.');
    expect(button('on')).toBe('');
    expect(button('unsupported')).toBe('');
    const tree = DesktopNoticesButton({ state: 'ask', onEnable: enable }) as Element;
    click(tree);
    expect(enable).toHaveBeenCalled();
  });

  it('opens a row in its dialog', () => {
    const select = vi.fn();
    const tree = UpcomingList({ schedules: [schedule('t1')], review: undefined, onSelect: select });
    const rows = [...elements(tree)].filter(element => (element.props.schedule as ScheduleView)?.id === 't1');
    const button = [...elements(rows[0], [rows[0]?.type as Component])].find(element => element.type === 'button');
    click(button);
    expect(select).toHaveBeenCalledWith('t1');
  });
});

describe('the schedule dialog', () => {
  const props = (change: Partial<ScheduleDetailsProps> = {}): ScheduleDetailsProps => ({
    schedule: schedule('t1'),
    offline: false,
    all: false,
    onShowAll: () => {},
    confirming: false,
    onConfirming: () => {},
    onAction: () => {},
    onOpen: () => {},
    zone,
    now,
    ...change,
  });
  const tree = (change: Partial<ScheduleDetailsProps> = {}) => [
    ...elements(<ScheduleDetails {...props(change)} />, [ScheduleDetails, ScheduleActions]),
  ];
  const button = (all: Element[], label: string) =>
    all.find(element => typeof element.props.onClick === 'function' && textOf(element).includes(label));

  it('shows the plan, the next time and the runs newest first, five until Show more', () => {
    const runs = Array.from({ length: 7 }, (_, index) => ({
      at: `2026-12-0${index + 1}T08:00:00Z`,
      status: 'no_change' as const,
      ...(index === 6 ? { status: 'done' as const, result: 'Price dropped.', manual: true } : {}),
    }));
    const all = tree({ schedule: schedule('t1', { runs, runCount: 7, nextAt: '2026-12-07T12:15:00Z' }) });
    const text = all.map(element => textOf(element)).join('\n');
    expect(text).toContain('Scheduled');
    expect(plain(text)).toContain('Every 15 minutes · No end · Ran 7 times · Next Today 12:15 PM');
    expect(text).toContain('Done · Run manually');
    expect(text).toContain('Price dropped.');
    expect(all.filter(element => element.type === 'li' && textOf(element).includes('On schedule'))).toHaveLength(4);
    expect(button(all, 'Show more')).toBeDefined();
    expect(button(tree({ schedule: schedule('t1', { runs, runCount: 7 }), all: true }), 'Show more')).toBeUndefined();
    expect(
      tree()
        .map(element => textOf(element))
        .join('\n'),
    ).toContain('Has not run yet');
  });

  it('names the goal the task tracks', () => {
    const words = (all: Element[]) => all.map(element => textOf(element)).join('\n');
    expect(words(tree({ goal: 'Learn Spanish' }))).toContain('Goal: Learn Spanish');
    expect(words(tree())).not.toContain('Goal:');
  });

  it("says a one-off's time once, the way the rows do, without a Next that repeats it", () => {
    const once = schedule('o', {
      when: 'Dec 7 18:11',
      ends: 'Runs once',
      timing: { type: 'once', at: '2026-12-07T18:11:00.000Z' },
      nextAt: '2026-12-07T18:11:00.000Z',
    });
    const text = plain(
      tree({ schedule: once })
        .map(element => textOf(element))
        .join('\n'),
    );
    expect(text).toContain('Today 6:11 PM · Runs once');
    expect(text).not.toContain('Next');
    expect(text).not.toContain('Dec 7');
  });

  it('runs now, pauses, resumes and cancels through session.scheduleAction', () => {
    const session = new Session(fakeTransport().transport);
    const act = vi.spyOn(session, 'scheduleAction').mockReturnValue(true);
    const onAction = (action: Parameters<Session['scheduleAction']>[1]) => session.scheduleAction('t1', action);
    const confirming = vi.fn();
    const active = tree({ onAction, onConfirming: confirming });
    click(button(active, 'Run now'));
    click(button(active, 'Pause'));
    const cancel = active.find(element => element.type === AlertDialogAction);
    expect(textOf(cancel)).toBe('Cancel task');
    click(cancel);
    expect(confirming).toHaveBeenCalledWith(false);
    const paused = tree({ schedule: schedule('t1', { status: 'paused' }), onAction });
    click(button(paused, 'Resume'));
    expect(act.mock.calls).toEqual([
      ['t1', 'runNow'],
      ['t1', 'pause'],
      ['t1', 'cancel'],
      ['t1', 'resume'],
    ]);
  });

  it('has no Run now for a reminder or while running, nothing to do once ended, and opens its chat', () => {
    const reminder = tree({ schedule: schedule('r1', { kind: 'reminder' }) });
    expect(button(reminder, 'Run now')).toBeUndefined();
    expect(textOf(reminder.find(element => element.type === AlertDialogAction))).toBe('Cancel reminder');
    const running = tree({ schedule: schedule('t1', { running: true }) });
    expect(button(running, 'Run now')?.props.disabled).toBe(true);
    const offline = tree({ offline: true });
    expect(button(offline, 'Pause')?.props.disabled).toBe(true);
    const ended = tree({ schedule: schedule('t1', { status: 'done' }) });
    expect(button(ended, 'Pause')).toBeUndefined();
    const open = vi.fn();
    click(button(tree({ onOpen: open }), 'Open its side chat'));
    expect(open).toHaveBeenCalled();
    expect(button(tree({ schedule: schedule('m', { conversation: 'main' }) }), 'Open main chat')).toBeDefined();
  });
});

describe('the Identity tab', () => {
  it('waits for the host', () => {
    expect(renderToStaticMarkup(<IdentityView identity={undefined} />)).toContain('Not connected yet.');
  });

  it('shows the SOUL and MEMORY cards with their dates, and the last consolidation with its report', () => {
    const identity: Identity = {
      name: 'Jason',
      bornAt: '2026-12-01T12:00:00Z',
      memoryUpdatedAt: '2026-12-06T12:00:00Z',
      consolidation: {
        at: '2026-12-07T03:00:00Z',
        report: { changed: [{ path: 'USER.md', note: 'Added the dentist & the clinic.' }], kept: 1, rejected: 2 },
      },
      inboxCount: 1,
    };
    const html = renderToStaticMarkup(<IdentityView identity={identity} zone={zone} />);
    expect(html).toContain('SOUL');
    expect(html).toContain('MEMORY');
    expect(html).toContain('12.01.26');
    expect(html).toContain('12.06.26');
    expect(html).toMatch(/Dec 7, 3:00\sAM/);
    expect(html).toContain('USER.md');
    expect(html).toContain('Added the dentist &amp; the clinic.');
    expect(html).toContain('Kept 1 · Rejected 2 · 1 candidate memory awaiting consolidation');
  });

  it('says when memory has not been consolidated, and when a run left no report', () => {
    const bare = renderToStaticMarkup(<IdentityView identity={{ name: 'Jason', inboxCount: 0 }} />);
    expect(bare).toContain('Memory has not been consolidated yet. No candidate memories awaiting consolidation.');
    expect(bare.match(/—/g)).toHaveLength(2);
    const noReport = renderToStaticMarkup(
      <IdentityView identity={{ name: 'Jason', consolidation: { at: '2026-12-07T03:00:00Z' }, inboxCount: 3 }} />,
    );
    expect(noReport).toContain('3 candidate memories awaiting consolidation.');
  });
});

describe('the agent panel', () => {
  function renderPanel(tab?: 'activity' | 'takeovers' | 'upcoming' | 'identity') {
    const session = new Session(fakeTransport().transport);
    session.store.set(state => ({
      ...state,
      link: 'open',
      agentName: 'Mose',
      identity: { name: 'Jason', inboxCount: 0 },
      activity: [entry('a')],
      topics: [topicOf('topic-1')],
      conversations: { ...state.conversations, main: { ...state.conversations.main!, turn: turnOf('idle') } },
    }));
    return renderToStaticMarkup(
      <AppContext value={{ session }}>
        <AgentPanel onClose={() => {}} onOpen={() => {}} {...(tab ? { defaultTab: tab } : {})} />
      </AppContext>,
    );
  }

  it('has the avatar, the name, the status and four tabs, Activity open', () => {
    const html = renderPanel();
    expect(html).toContain('data-slot="avatar"');
    expect(html).toContain('Jason');
    expect(html).toContain('Connected');
    for (const label of ['Activity', 'Takeovers', 'Upcoming', 'Identity'])
      expect(html).toContain(`aria-label="${label}"`);
    expect(html).toContain('Interview questions');
    expect(html).toContain('aria-label="Close agent panel"');
  });

  it('opens on another tab', () => {
    expect(renderPanel('identity')).toContain('Recent consolidation');
    expect(renderPanel('takeovers')).toContain('Takeover log');
    expect(renderPanel('upcoming')).toContain('Nothing scheduled.');
  });
});

describe('the panel toggles', () => {
  const toggles = (open: boolean) => {
    const toggle = vi.fn<PanelToggle['toggle']>();
    const panel: PanelToggle = { open, toggle };
    const all = [
      ...elements(<AgentButton name="Mose" caption="Thinking…" panel={panel} />, [AgentButton]),
      ...elements(<PanelButton panel={panel} />, [PanelButton]),
    ].filter(element => element.props['aria-controls'] === 'agent-panel');
    return { all, toggle };
  };

  it('are the avatar with the name and a panel button, both buttons naming the agent panel they control', () => {
    const { all } = toggles(false);
    expect(all).toHaveLength(2);
    expect(all[0]!.type).toBe('button');
    for (const element of all) {
      expect(element.props['aria-expanded']).toBe(false);
      expect(element.props['aria-label']).toBe('Open agent panel');
    }
    for (const element of toggles(true).all) {
      expect(element.props['aria-expanded']).toBe(true);
      expect(element.props['aria-label']).toBe('Close agent panel');
    }
  });

  it('toggle the panel from the button clicked, so focus can come back to it', () => {
    const { all, toggle } = toggles(false);
    for (const element of all) {
      const target = { id: String(element.type) } as unknown as HTMLElement;
      (element.props.onClick as (event: { currentTarget: HTMLElement }) => void)({ currentTarget: target });
      expect(toggle).toHaveBeenLastCalledWith(target);
    }
    expect(toggle).toHaveBeenCalledTimes(2);
  });

  it("draw the avatar and name, with what the agent is doing announced beside the button's own label", () => {
    const session = new Session(fakeTransport().transport);
    const html = renderToStaticMarkup(
      <AppContext value={{ session }}>
        <AgentButton name="Mose" caption="Thinking…" panel={{ open: false, toggle: () => {} }} />
      </AppContext>,
    );
    expect(html).toContain('data-slot="avatar"');
    expect(html).toContain('>Mose<');
    expect(html).toMatch(/role="status" class="sr-only">Thinking…</);
    expect(html.match(/role="status"/g)).toHaveLength(1);
  });
});

describe('the morning review in Upcoming', () => {
  const heartbeat: HeartbeatView = {
    title: 'Heartbeat',
    when: 'Every day at 7:00 AM',
    ends: 'Never',
    status: 'active',
    nextAt: '2026-12-08T07:00:00Z',
    lastRunAt: '2026-12-07T07:00:00Z',
    lastResult: 'Nothing new.',
  };
  const tree = (view: HeartbeatView, offline = false) => [
    ...elements(
      <HeartbeatDetails
        heartbeat={view}
        offline={offline}
        onAction={() => {}}
        onOpen={() => {}}
        zone={zone}
        now={now}
      />,
      [HeartbeatDetails],
    ),
  ];
  const text = (all: Element[]) => all.map(element => textOf(element)).join('\n');
  /** The button with that label, and whether it can be pressed. */
  const button = (all: Element[], label: string) => {
    const found = all.find(element => typeof element.props.onClick === 'function' && textOf(element) === label);
    return found && { enabled: !found.props.disabled };
  };

  it('opens its dialog from the row once the host sent its schedule', () => {
    const review: ReviewState = { nextAt: '2026-12-08T07:00:00Z', quiet: false, pending: 0 };
    const row = (onSelectReview?: () => void) =>
      renderToStaticMarkup(
        <UpcomingList
          schedules={[]}
          review={review}
          onSelect={() => {}}
          onSelectReview={onSelectReview}
          zone={zone}
          now={now}
        />,
      );
    expect(row(() => {})).toMatch(/<button[^>]*>.*Morning review/);
    expect(row()).not.toMatch(/<button[^>]*>.*Morning review/);
    const paused = renderToStaticMarkup(
      <UpcomingList
        schedules={[]}
        review={{ quiet: false, pending: 1 }}
        paused
        onSelect={() => {}}
        zone={zone}
        now={now}
      />,
    );
    expect(paused).toContain('Paused · 1 item waiting');
    expect(paused).toContain('opacity-70');
  });

  it('shows when it runs, its last run, Run now and Pause; Resume while paused; never Cancel', () => {
    const active = tree(heartbeat);
    expect(text(active)).toContain('Scheduled');
    expect(plain(text(active))).toContain('Every day at 7:00 AM · Next Tomorrow 7:00 AM');
    expect(text(active)).toContain('HEARTBEAT.md');
    expect(text(active)).toContain('Last run');
    expect(text(active)).toContain('Nothing new.');
    expect(button(active, 'Run now')).toEqual({ enabled: true });
    expect(button(active, 'Pause')).toEqual({ enabled: true });
    expect(text(active)).not.toContain('Cancel');
    const { nextAt: _next, ...unscheduled } = heartbeat;
    const paused = tree({ ...unscheduled, status: 'paused' });
    expect(text(paused)).toContain('Paused');
    expect(button(paused, 'Resume')).toEqual({ enabled: true });
    expect(text(paused)).not.toContain('Next');
    const running = tree({ ...heartbeat, running: true });
    expect(text(running)).toContain('Running');
    expect(button(running, 'Run now')).toEqual({ enabled: false });
    expect(button(tree(heartbeat, true), 'Pause')).toEqual({ enabled: false });
  });

  it('keeps the heartbeat the host sends and sends its actions', async () => {
    const { transport, sockets } = fakeTransport();
    const session = new Session(transport);
    session.start();
    await settle();
    const socket = sockets[0]! as FakeSocket;
    socket.open();
    socket.receive({ t: 'heartbeat', heartbeat });
    expect(session.store.get().heartbeat).toEqual(heartbeat);
    session.heartbeatAction('runNow');
    expect(socket.sent.at(-1)).toMatchObject({ t: 'heartbeat.action', action: 'runNow' });
  });
});
