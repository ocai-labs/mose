// The main chat's morning review without a model (fake clock, fake main chat and feed): when it is due (every rule of
// reviewDue), what its input says, which answers are kept and which are quiet (saysSomething), what a completed review
// marks and records (one row per review, plain text in its notice), that a failed one marks nothing and is retried at
// most 3 times a day (attempts and the last review kept across restarts), that one the user stopped ends the day, the
// first tick waiting for the browser tools, its state while it runs, no model, and the shortcut when there is nothing
// to look at; the heartbeat's Pause, Resume and Run now, and its row (heartbeatView).
import type { AgentNotice } from '@mose/protocol';
import { MAIN, topicHref } from '@mose/protocol';
import { describe, expect, it } from 'vitest';
import type { HostTurnRequest, HostTurnResult, HostTurnStart } from '../../src/chat/host-turn.ts';
import { plainText, saysSomething } from '../../src/review/answer.ts';
import { HEARTBEAT_TITLE, heartbeatView } from '../../src/review/heartbeat.ts';
import { PROACTIVE_TEMPLATE, parseProactivePreferences } from '../../src/review/preferences.ts';
import {
  LATE_MS,
  QUIET_REPLY,
  RETRY_MS,
  Review,
  type ReviewAttempts,
  type ReviewDue,
  ReviewRefusal,
  reviewDue,
  reviewInput,
  TICK_MS,
} from '../../src/review/review.ts';
import type { Feed, FeedEntry } from '../../src/review/types.ts';
import { until } from './helpers/scripted-model.ts';

const LA = 'America/Los_Angeles';
const at = (iso: string) => Date.parse(iso);
const iso = (ms: number) => new Date(ms).toISOString();
const DEFAULTS = parseProactivePreferences(PROACTIVE_TEMPLATE);
const prefsWith = (...lines: string[]) => parseProactivePreferences(`## When\n${lines.join('\n')}\n`);
// Monday 2026-10-19: the default window opens at 07:00 PDT, 14:00Z.
const MONDAY = '2026-10-19';
const OPENS = at('2026-10-19T14:00:00Z');
const TUESDAY_OPENS = at('2026-10-20T14:00:00Z');

const due = (o: Partial<Parameters<typeof reviewDue>[0]> = {}): ReviewDue =>
  reviewDue({
    now: OPENS,
    zone: LA,
    prefs: DEFAULTS,
    attemptsToday: 0,
    mainBusy: false,
    userActive: false,
    hasModel: true,
    ...o,
  });

describe('reviewDue', () => {
  it('is due at the start of the first allowed window, once a day', () => {
    expect(due()).toEqual({ due: true, day: MONDAY, late: false });
    expect(due({ now: OPENS - 60_000 })).toEqual({ due: false, nextAt: OPENS });
    expect(due({ now: at('2026-10-19T07:00:00Z') })).toEqual({ due: false, nextAt: OPENS }); // 00:00 PDT
    expect(due({ lastDay: MONDAY, now: OPENS + 3_600_000 })).toEqual({ due: false, nextAt: TUESDAY_OPENS });
    expect(due({ lastDay: '2026-10-18' })).toEqual({ due: true, day: MONDAY, late: false });
  });

  it('runs late, once, when the host was off at the window start', () => {
    expect(due({ now: OPENS + LATE_MS })).toEqual({ due: true, day: MONDAY, late: false });
    expect(due({ now: OPENS + LATE_MS + 60_000 })).toEqual({ due: true, day: MONDAY, late: true });
    expect(due({ now: at('2026-10-19T21:00:00Z') })).toEqual({ due: true, day: MONDAY, late: true }); // 14:00
  });

  it('never runs in quiet hours: after the day ends it waits for the next day', () => {
    // 22:00 PDT Monday, no review yet today.
    expect(due({ now: at('2026-10-20T05:00:00Z') })).toEqual({ due: false, nextAt: TUESDAY_OPENS });
    // Two windows: at noon (quiet) the second window today still gets today's review, late.
    const split = prefsWith('- 07:00-09:00', '- 18:00-21:00');
    const evening = at('2026-10-20T01:00:00Z'); // 18:00 PDT Monday
    expect(due({ prefs: split, now: at('2026-10-19T19:00:00Z') })).toEqual({ due: false, nextAt: evening });
    expect(due({ prefs: split, now: evening })).toEqual({ due: true, day: MONDAY, late: true });
  });

  it('skips a day marked off', () => {
    const prefs = prefsWith('- 07:00-21:30', '- Monday off');
    expect(due({ prefs })).toEqual({ due: false, nextAt: TUESDAY_OPENS });
    expect(due({ prefs, now: TUESDAY_OPENS })).toEqual({ due: true, day: '2026-10-20', late: false });
  });

  it('waits while main is busy or the user is active there', () => {
    expect(due({ mainBusy: true, now: OPENS + 60_000 })).toEqual({ due: false, nextAt: OPENS });
    expect(due({ userActive: true })).toEqual({ due: false, nextAt: OPENS });
  });

  it('is never due without a model', () => {
    expect(due({ hasModel: false })).toEqual({ due: false });
  });

  it('retries 10 minutes after an attempt, at most 3 attempts a day', () => {
    const first = OPENS;
    expect(due({ attemptsToday: 1, lastAttemptAt: first, now: first + 5 * 60_000 })).toEqual({
      due: false,
      nextAt: first + RETRY_MS,
    });
    expect(due({ attemptsToday: 1, lastAttemptAt: first, now: first + RETRY_MS })).toEqual({
      due: true,
      day: MONDAY,
      late: false,
    });
    expect(due({ attemptsToday: 3, lastAttemptAt: first, now: first + 3_600_000 })).toEqual({
      due: false,
      nextAt: TUESDAY_OPENS,
    });
  });

  it('follows local wall time across DST', () => {
    // Sunday 2026-11-01: 07:00 PST is 15:00Z.
    expect(due({ now: at('2026-11-01T14:30:00Z') })).toEqual({ due: false, nextAt: at('2026-11-01T15:00:00Z') });
    expect(due({ now: at('2026-11-01T15:00:00Z') })).toEqual({ due: true, day: '2026-11-01', late: false });
    // Sunday 2026-03-08: 07:00 PDT is 14:00Z.
    expect(due({ now: at('2026-03-08T13:59:00Z') })).toEqual({ due: false, nextAt: at('2026-03-08T14:00:00Z') });
    // The day after a review in another zone: Shanghai's 07:00 on 2026-10-20 is 23:00Z the day before.
    expect(due({ zone: 'Asia/Shanghai', now: at('2026-10-19T23:00:00Z'), lastDay: '2026-10-19' })).toEqual({
      due: true,
      day: '2026-10-20',
      late: false,
    });
  });
});

let seq = 0;
const entry = (o: Partial<FeedEntry> & { conversation: string }): FeedEntry => ({
  id: `e${++seq}`,
  kind: 'run',
  title: 'Interview topic · Daily questions',
  summary: 'Three new questions.',
  at: '2026-10-19T04:00:00.000Z',
  status: 'done',
  kept: true,
  review: 'pending',
  ...o,
});
const TITLES: Record<string, string> = { 'topic-a': 'Interview topic', 'topic-b': 'Domain watch' };

describe('reviewInput', () => {
  const base = {
    now: OPENS,
    zone: LA,
    title: (id: string) => TITLES[id] ?? '',
    prefs: DEFAULTS,
    heartbeat: [] as string[],
    late: false,
  };

  it('groups the entries by topic, with each topic title, its link and each summary', () => {
    const text = reviewInput({
      ...base,
      entries: [
        entry({ conversation: 'topic-a', summary: 'LC 480 notes posted.' }),
        entry({ conversation: 'topic-b', title: 'Domain watch · Price', summary: 'example.com dropped to $9.' }),
        entry({ conversation: 'topic-a', kind: 'turn', title: 'Interview topic · Find more', status: 'failed' }),
      ],
    });
    expect(text).toContain('Monday 2026-10-19 07:00 UTC-07:00');
    expect(text).toContain('3 entries');
    const a = text.indexOf('### Interview topic');
    const b = text.indexOf('### Domain watch');
    expect(a).toBeGreaterThan(-1);
    expect(b).toBeGreaterThan(a);
    expect(text).toContain(`[Interview topic](${topicHref('topic-a')})`);
    expect(text).toContain(`[Domain watch](${topicHref('topic-b')})`);
    // Both entries of topic-a sit under its heading, before topic-b's.
    expect(text.indexOf('LC 480 notes posted.')).toBeGreaterThan(a);
    expect(text.indexOf('LC 480 notes posted.')).toBeLessThan(b);
    expect(text.indexOf('Find more')).toBeLessThan(b);
    expect(text).toContain('scheduled task run · done · Daily questions');
    expect(text).toContain('failed · Find more');
    expect(text).toContain('example.com dropped to $9.');
    expect(text).toContain(`reply with exactly ${QUIET_REPLY}`);
    expect(text).toContain('marks every entry above as reviewed');
    expect(text).toContain('Write in the language the user writes in (in this chat, or in their topics');
    expect(text).not.toContain('later than usual');
    expect(text).not.toContain('HEARTBEAT.md');
    expect(text).not.toContain('NOW.md');
  });

  it('clips each summary to 2000 characters', () => {
    const text = reviewInput({ ...base, entries: [entry({ conversation: 'topic-a', summary: 'x'.repeat(5000) })] });
    expect(text).toContain(`${'x'.repeat(1998)}…`);
    expect(text).not.toContain('x'.repeat(2000));
  });

  it('carries the checklist, open NOW items, the preferences and lateness', () => {
    const prefs = parseProactivePreferences(
      '## Tell me about\n- price drops\n## Never tell me about\n- sports\n## When\n- 07:00-21:30\n## How\nOne line',
    );
    const text = reviewInput({
      ...base,
      now: at('2026-10-19T21:00:00Z'),
      prefs,
      entries: [],
      heartbeat: ['Check the blog for new posts'],
      openNow: ['- [ ] Renew the passport (2026-10-25)'],
      late: true,
    });
    expect(text).toContain('No topic has anything new');
    expect(text).toContain("## The user's checklist (HEARTBEAT.md)\n\n- Check the blog for new posts");
    expect(text).toContain('- [ ] Renew the passport (2026-10-25)');
    expect(text).toContain('Tell me about: price drops');
    expect(text).toContain('Never tell me about: sports');
    expect(text).toContain('Format: One line');
    expect(text).toContain('later than usual');
    expect(text).toContain('began at 07:00 today');
  });
});

/** A fake main chat: startHost records the request; finish() ends the turn as Conversation would (keep → dropped). */
function fakeMain() {
  const requests: HostTurnRequest[] = [];
  let end: ((r: HostTurnResult) => void) | undefined;
  let fail: ((e: unknown) => void) | undefined;
  const main = {
    busy: false,
    userActive: false,
    refuse: undefined as 'busy' | 'noModel' | 'closed' | undefined,
    requests,
    startHost(r: HostTurnRequest): HostTurnStart {
      if (main.refuse) return { refused: main.refuse };
      requests.push(r);
      const turnId = `turn-${requests.length}`;
      const done = new Promise<HostTurnResult>((resolve, reject) => {
        end = resolve;
        fail = reject;
      });
      return { turnId, done };
    },
    finish(
      o: { answer?: string; outcome?: HostTurnResult['outcome']; userJoined?: boolean; stoppedEarly?: boolean } = {},
    ) {
      const request = requests.at(-1)!;
      const result: HostTurnResult = {
        turnId: `turn-${requests.length}`,
        outcome: o.outcome ?? 'completed',
        answer: o.answer ?? '',
        userJoined: o.userJoined ?? false,
        dropped: false,
      };
      end!({ ...result, dropped: o.stoppedEarly === true || !(request.keep?.(result) ?? true) });
    },
    reject(error: unknown) {
      fail!(error);
    },
  };
  return main;
}

function fakeFeed(entries: FeedEntry[]) {
  const rows: FeedEntry[] = [...entries];
  const feed: Feed & { rows: FeedEntry[]; marked: string[][] } = {
    rows,
    marked: [],
    pending: () => rows.filter(e => e.review === 'pending'),
    markReviewed(ids) {
      feed.marked.push([...ids]);
      for (const row of rows) if (ids.includes(row.id)) row.review = 'reviewed';
    },
    add(e) {
      const row = { ...e, id: e.id ?? `r${rows.length}` } as FeedEntry;
      const at = rows.findIndex(r => r.id === row.id);
      if (at >= 0) rows.splice(at, 1);
      rows.unshift(row);
      return row;
    },
    view: () => rows,
  };
  return feed;
}

/** What the caller keeps across restarts (main's meta in app.ts). */
interface Saved {
  lastDay?: string;
  lastAt?: string;
  attempts?: ReviewAttempts;
  paused?: boolean;
}

function setup(
  o: { entries?: FeedEntry[]; heartbeat?: string[]; openNow?: string[]; hasModel?: boolean; saved?: Saved } = {},
) {
  const saved: Saved = o.saved ?? {};
  const clock = { now: OPENS };
  const main = fakeMain();
  const feed = fakeFeed(o.entries ?? [entry({ conversation: 'topic-a' }), entry({ conversation: 'topic-b' })]);
  const notices: AgentNotice[] = [];
  const logs: string[] = [];
  let changed = 0;
  const review = new Review({
    main: () => main,
    feed,
    preferences: () => DEFAULTS,
    heartbeat: () => o.heartbeat ?? [],
    openNow: () => o.openNow ?? [],
    hasModel: () => o.hasModel ?? true,
    zone: () => LA,
    title: id => TITLES[id] ?? '',
    lastDay: () => saved.lastDay,
    setLastDay: day => {
      saved.lastDay = day;
    },
    lastAt: () => saved.lastAt,
    setLastAt: at => {
      saved.lastAt = at;
    },
    attempts: () => saved.attempts,
    setAttempts: a => {
      saved.attempts = a;
    },
    paused: () => saved.paused === true,
    setPaused: paused => {
      saved.paused = paused;
    },
    notify: n => notices.push(n),
    changed: () => changed++,
    now: () => clock.now,
    log: line => logs.push(line),
  });
  /** Ticks at `ms` and, when it started a turn, ends it with `end`. */
  const tickAt = async (ms: number, end?: Parameters<typeof main.finish>[0]) => {
    clock.now = ms;
    const before = main.requests.length;
    const ticking = review.tick();
    if (end && main.requests.length > before) main.finish(end);
    await ticking;
    return main.requests.length > before;
  };
  return {
    review,
    main,
    feed,
    notices,
    logs,
    clock,
    tickAt,
    saved,
    lastDay: () => saved.lastDay,
    changed: () => changed,
  };
}

describe('Review', () => {
  it('starts one review turn in main with the input and the review origin', async () => {
    const { main, tickAt } = setup();
    expect(await tickAt(OPENS - 60_000)).toBe(false);
    expect(await tickAt(OPENS, { answer: QUIET_REPLY })).toBe(true);
    expect(main.requests).toHaveLength(1);
    const [request] = main.requests;
    expect(request!.origin).toEqual({ kind: 'review' });
    expect(request!.text).toContain(`[Interview topic](${topicHref('topic-a')})`);
    expect(await tickAt(OPENS + 3_600_000)).toBe(false);
  });

  it('keeps the turn only when the user joined or the answer says something', async () => {
    const { main, tickAt } = setup();
    await tickAt(OPENS, { answer: QUIET_REPLY });
    const keep = main.requests[0]!.keep!;
    const result = (answer: string, userJoined = false): HostTurnResult => ({
      turnId: 't',
      outcome: 'completed',
      answer,
      userJoined,
      dropped: false,
    });
    expect(keep(result(QUIET_REPLY))).toBe(false);
    expect(keep(result(`  ${QUIET_REPLY}\n`))).toBe(false);
    expect(keep(result(''))).toBe(false);
    expect(keep(result('   '))).toBe(false);
    expect(keep(result(QUIET_REPLY, true))).toBe(true);
    expect(keep(result('LC 480 notes are in the interview topic.'))).toBe(true);
    expect(keep(result(`${QUIET_REPLY} — but one thing`))).toBe(true);
    // A review that failed or was stopped after streaming some text is not kept (it is retried, or the day is done).
    expect(keep({ ...result('Half a sentence'), outcome: 'failed' })).toBe(false);
    expect(keep({ ...result('Half a sentence'), outcome: 'interrupted' })).toBe(false);
    expect(keep({ ...result('Half a sentence', true), outcome: 'failed' })).toBe(true);
    // A hand-back's continuation keeps what it says, however it ended, and drops a quiet one.
    expect(keep({ ...result('Solved: the blog has a new post.'), outcome: 'failed', continued: true })).toBe(true);
    expect(keep({ ...result('`NO_REPLY`'), continued: true })).toBe(false);
  });

  it('a quiet review marks its entries, sets the day and records a quiet row, without a notice', async () => {
    const s = setup();
    const ids = s.feed.pending().map(e => e.id);
    await s.tickAt(OPENS, { answer: QUIET_REPLY });
    expect(s.feed.marked).toEqual([ids]);
    expect(s.feed.pending()).toEqual([]);
    expect(s.lastDay()).toBe(MONDAY);
    expect(s.feed.rows[0]).toMatchObject({
      kind: 'review',
      status: 'quiet',
      count: 2,
      conversation: 'main',
      title: 'Morning review',
      summary: 'Reviewed 2 entries; nothing to say',
      at: iso(OPENS),
      kept: false,
      turnId: 'turn-1',
    });
    expect(s.notices).toEqual([]);
    expect(s.changed()).toBeGreaterThan(0);
    expect(s.review.state()).toMatchObject({
      lastAt: iso(OPENS),
      pending: 0,
      quiet: false,
      nextAt: iso(TUESDAY_OPENS),
    });
  });

  it('a review that says something is kept, recorded as said and notified, as plain text', async () => {
    const s = setup();
    await s.tickAt(OPENS, { answer: '**LC 480** notes are in [Interview topic](#topic/topic-a).' });
    expect(s.feed.rows[0]).toMatchObject({
      id: 'turn:turn-1',
      kind: 'review',
      status: 'said',
      count: 2,
      kept: true,
      summary: 'LC 480 notes are in Interview topic.',
    });
    expect(s.notices).toEqual([
      {
        kind: 'review',
        title: 'Morning review',
        text: 'LC 480 notes are in Interview topic.',
        at: iso(OPENS),
        conversation: 'main',
      },
    ]);
  });

  it('a review the user wrote into is one row, said only when it says something, and never notified', async () => {
    const said = setup();
    // The user's turn row (their message made it theirs) comes first; the review's row replaces it.
    said.feed.add({
      id: 'turn:turn-1',
      conversation: MAIN,
      kind: 'turn',
      title: 'and?',
      summary: '',
      at: iso(OPENS),
      status: 'done',
      kept: true,
    });
    await said.tickAt(OPENS, { answer: 'Two notes for you.', userJoined: true });
    expect(said.feed.rows.filter(e => e.id === 'turn:turn-1')).toEqual([
      expect.objectContaining({ kind: 'review', status: 'said', kept: true }),
    ]);
    expect(said.notices).toEqual([]);
    const quiet = setup();
    await quiet.tickAt(OPENS, { answer: QUIET_REPLY, userJoined: true });
    expect(quiet.feed.rows[0]).toMatchObject({ id: 'turn:turn-1', kind: 'review', status: 'quiet', kept: true });
    expect(quiet.notices).toEqual([]);
  });

  it('a review the user stopped marks nothing, but the day is done', async () => {
    for (const stoppedEarly of [false, true]) {
      const s = setup();
      expect(await s.tickAt(OPENS, { outcome: 'interrupted', answer: 'Half', stoppedEarly })).toBe(true);
      expect(s.feed.marked).toEqual([]);
      expect(s.feed.pending()).toHaveLength(2);
      expect(s.lastDay()).toBe(MONDAY);
      expect(s.feed.rows[0]).toMatchObject({ id: 'turn:turn-1', kind: 'review', status: 'interrupted', kept: false });
      expect(s.notices).toEqual([]);
      expect(await s.tickAt(OPENS + RETRY_MS)).toBe(false);
    }
  });

  it('a failed review marks nothing; it is retried after 10 minutes, at most 3 times a day', async () => {
    const s = setup();
    expect(await s.tickAt(OPENS, { outcome: 'failed' })).toBe(true);
    expect(s.feed.marked).toEqual([]);
    expect(s.lastDay()).toBeUndefined();
    expect(s.feed.rows.some(e => e.kind === 'review')).toBe(false);
    expect(s.review.state().nextAt).toBe(iso(OPENS + RETRY_MS));
    expect(await s.tickAt(OPENS + 5 * 60_000)).toBe(false);
    expect(await s.tickAt(OPENS + RETRY_MS, { outcome: 'failed', answer: 'Half a sent' })).toBe(true);
    expect(
      s.main.requests[1]!.keep!({
        turnId: 't',
        outcome: 'failed',
        answer: 'Half a sent',
        userJoined: false,
        dropped: false,
      }),
    ).toBe(false);
    // A turn that rejects counts as failed too.
    s.clock.now = OPENS + 2 * RETRY_MS;
    const ticking = s.review.tick();
    s.main.reject(new Error('boom'));
    await ticking;
    expect(s.main.requests).toHaveLength(3);
    expect(await s.tickAt(OPENS + 4 * RETRY_MS)).toBe(false);
    expect(s.feed.marked).toEqual([]);
    expect(s.review.state().nextAt).toBe(iso(TUESDAY_OPENS));
    expect(s.saved.attempts).toEqual({ day: MONDAY, count: 3, lastAt: OPENS + 2 * RETRY_MS });
    // The next day starts over.
    expect(await s.tickAt(TUESDAY_OPENS, { answer: QUIET_REPLY })).toBe(true);
    expect(s.lastDay()).toBe('2026-10-20');
    expect(s.feed.marked).toHaveLength(1);
  });

  it('a start main refuses is not an attempt: the next tick tries again', async () => {
    const s = setup();
    s.main.refuse = 'busy';
    expect(await s.tickAt(OPENS)).toBe(false);
    expect(await s.tickAt(OPENS + 60_000)).toBe(false);
    s.main.refuse = undefined;
    expect(await s.tickAt(OPENS + 120_000, { answer: QUIET_REPLY })).toBe(true);
    expect(s.lastDay()).toBe(MONDAY);
  });

  it('waits while main is busy or the user is talking there', async () => {
    const s = setup();
    s.main.busy = true;
    expect(await s.tickAt(OPENS)).toBe(false);
    s.main.busy = false;
    s.main.userActive = true;
    expect(await s.tickAt(OPENS + 60_000)).toBe(false);
    // Waiting for main, or due before the next tick: nextAt stays the time it was due (in the past).
    expect(s.review.state().nextAt).toBe(iso(OPENS));
    s.main.userActive = false;
    expect(s.review.state().nextAt).toBe(iso(OPENS));
    expect(await s.tickAt(OPENS + 120_000, { answer: QUIET_REPLY })).toBe(true);
  });

  it('does nothing without a model, and nothing in quiet hours', async () => {
    const none = setup({ hasModel: false });
    expect(await none.tickAt(OPENS)).toBe(false);
    expect(none.feed.rows.some(e => e.kind === 'review')).toBe(false);
    expect(none.lastDay()).toBeUndefined();
    expect(none.review.state()).toEqual({ quiet: false, pending: 2 });
    const night = setup();
    expect(await night.tickAt(at('2026-10-19T06:00:00Z'))).toBe(false); // 23:00 PDT Sunday
    expect(night.review.state()).toMatchObject({ quiet: true, nextAt: iso(OPENS), pending: 2 });
  });

  it('with nothing to look at, the day is done without a model call', async () => {
    const s = setup({ entries: [] });
    expect(await s.tickAt(OPENS)).toBe(false);
    expect(s.lastDay()).toBe(MONDAY);
    expect(s.feed.rows[0]).toMatchObject({
      kind: 'review',
      status: 'quiet',
      count: 0,
      summary: 'Nothing to review',
      kept: false,
    });
    expect(s.feed.rows[0]!.turnId).toBeUndefined();
    expect(s.notices).toEqual([]);
  });

  it('runs when main talked since the last review, though no topic has news', async () => {
    const talk = entry({ conversation: MAIN, kind: 'turn', at: iso(OPENS - 3_600_000) });
    delete talk.review;
    const s = setup({ entries: [talk] });
    expect(await s.tickAt(OPENS, { answer: QUIET_REPLY })).toBe(true);
    expect(s.main.requests).toHaveLength(1);
  });

  it('runs for the checklist or open NOW items alone, marked late after the host was off', async () => {
    const checklist = setup({ entries: [], heartbeat: ['Check the blog'] });
    expect(await checklist.tickAt(at('2026-10-19T19:00:00Z'), { answer: QUIET_REPLY })).toBe(true);
    expect(checklist.main.requests[0]!.text).toContain('- Check the blog');
    expect(checklist.main.requests[0]!.text).toContain('later than usual');
    expect(checklist.feed.rows[0]).toMatchObject({
      status: 'quiet',
      count: 0,
      summary: expect.stringContaining('checklist'),
    });
    const now = setup({ entries: [], openNow: ['- [ ] Renew the passport'] });
    expect(await now.tickAt(OPENS, { answer: QUIET_REPLY })).toBe(true);
    expect(now.main.requests[0]!.text).toContain('Renew the passport');
  });

  it('marks only the entries in its input: one that arrives while it runs stays pending', async () => {
    const s = setup();
    s.clock.now = OPENS;
    const ticking = s.review.tick();
    s.feed.rows.push(entry({ id: 'late-arrival', conversation: 'topic-b' }));
    s.main.finish({ answer: QUIET_REPLY });
    await ticking;
    expect(s.feed.pending().map(e => e.id)).toEqual(['late-arrival']);
    expect(s.review.state().pending).toBe(1);
  });

  it('start ticks at once and every minute; close stops it', async () => {
    const timers: (() => void)[] = [];
    const main = fakeMain();
    const review = new Review({
      main: () => main,
      feed: fakeFeed([]),
      preferences: () => DEFAULTS,
      heartbeat: () => ['Check the blog'],
      hasModel: () => true,
      zone: () => LA,
      title: () => '',
      lastDay: () => undefined,
      setLastDay: () => {},
      notify: () => {},
      changed: () => {},
      now: () => OPENS,
      setInterval: ((fn: () => void) => {
        timers.push(fn);
        return 1;
      }) as unknown as typeof setInterval,
      clearInterval: (() => {}) as unknown as typeof clearInterval,
      log: () => {},
    });
    review.start();
    expect(main.requests).toHaveLength(1);
    expect(timers).toHaveLength(1);
    // While that review runs, a tick does nothing.
    timers[0]!();
    expect(main.requests).toHaveLength(1);
    review.close();
    main.finish({ answer: QUIET_REPLY });
    await Promise.resolve();
    timers[0]!();
    expect(main.requests).toHaveLength(1);
  });
});

describe('Review across restarts', () => {
  it('keeps the attempts: a restart after three failed reviews does not try a fourth that day', async () => {
    const saved: Saved = {};
    const first = setup({ saved });
    await first.tickAt(OPENS, { outcome: 'failed' });
    await first.tickAt(OPENS + RETRY_MS, { outcome: 'failed' });
    first.review.close();
    // Restarted: the third attempt waits out the retry time, then is the last one.
    const second = setup({ saved });
    expect(await second.tickAt(OPENS + RETRY_MS + 60_000)).toBe(false);
    expect(await second.tickAt(OPENS + 2 * RETRY_MS, { outcome: 'failed' })).toBe(true);
    second.review.close();
    const third = setup({ saved });
    expect(await third.tickAt(OPENS + 4 * RETRY_MS)).toBe(false);
    expect(third.review.state().nextAt).toBe(iso(TUESDAY_OPENS));
  });

  it('keeps when the last review ran: main talking before it does not wake the next one', async () => {
    const talk = entry({ conversation: MAIN, kind: 'turn', at: iso(OPENS - 3_600_000) });
    delete talk.review;
    // The last review ran after that talk, and its row has since left the newest rows.
    const saved: Saved = { lastDay: '2026-10-18', lastAt: iso(OPENS - 1_800_000) };
    const s = setup({ entries: [talk], saved });
    expect(await s.tickAt(OPENS)).toBe(false);
    expect(s.feed.rows[0]).toMatchObject({ kind: 'review', summary: 'Nothing to review' });
    expect(s.saved.lastAt).toBe(iso(OPENS));
    expect(s.review.state().lastAt).toBe(iso(OPENS));
  });
});

describe('Review start and state', () => {
  function started(ready?: Promise<unknown>) {
    const timers: (() => void)[] = [];
    const main = fakeMain();
    let day: string | undefined;
    const review = new Review({
      main: () => main,
      feed: fakeFeed([]),
      preferences: () => DEFAULTS,
      heartbeat: () => ['Check the blog'],
      hasModel: () => true,
      zone: () => LA,
      title: () => '',
      lastDay: () => day,
      setLastDay: d => {
        day = d;
      },
      ...(ready ? { ready: () => ready } : {}),
      notify: () => {},
      changed: () => {},
      now: () => OPENS + 60_000,
      setInterval: ((fn: () => void) => {
        timers.push(fn);
        return 1;
      }) as unknown as typeof setInterval,
      clearInterval: (() => {}) as unknown as typeof clearInterval,
      log: () => {},
    });
    review.start();
    return { review, main, timers };
  }

  it('the first tick waits for the browser tools to be ready', async () => {
    let resolve!: () => void;
    const s = started(new Promise<void>(r => (resolve = r)));
    expect(s.main.requests).toHaveLength(0);
    resolve();
    await new Promise(r => setTimeout(r, 0));
    expect(s.main.requests).toHaveLength(1);
  });

  it(`without ready tools, the first tick comes after ${TICK_MS / 1000} s`, async () => {
    const s = started(new Promise(() => {}));
    expect(s.main.requests).toHaveLength(0);
    s.timers[0]!();
    expect(s.main.requests).toHaveLength(1);
    // Tools that fail to start do not tick early either.
    const failing = started(Promise.reject(new Error('no browser')));
    await new Promise(r => setTimeout(r, 0));
    expect(failing.main.requests).toHaveLength(0);
  });

  it('while a review runs, state says so and keeps nextAt at the time it was due', async () => {
    const s = started();
    expect(s.main.requests).toHaveLength(1);
    expect(s.review.state()).toMatchObject({ running: true, nextAt: iso(OPENS) });
    s.main.finish({ answer: QUIET_REPLY });
    await new Promise(r => setTimeout(r, 0));
    expect(s.review.state().running).toBeUndefined();
    expect(s.review.state().nextAt).toBe(iso(TUESDAY_OPENS));
  });
});

describe('the heartbeat', () => {
  it('paused, the review does not run on its own and has no next time; resumed, it does', async () => {
    const s = setup();
    s.review.setPaused(true);
    expect(s.saved.paused).toBe(true);
    expect(s.changed()).toBe(1);
    expect(await s.tickAt(OPENS)).toBe(false);
    expect(s.review.state().nextAt).toBeUndefined();
    // Kept across restarts.
    const again = setup({ saved: s.saved });
    expect(again.review.paused).toBe(true);
    expect(await again.tickAt(OPENS)).toBe(false);
    again.review.setPaused(false);
    expect(again.saved.paused).toBe(false);
    expect(await again.tickAt(OPENS + 60_000, { answer: QUIET_REPLY })).toBe(true);
  });

  it('runs now, whatever the hour and the pause; it is the day’s review but not one of its attempts', async () => {
    const s = setup();
    s.review.setPaused(true);
    s.clock.now = OPENS - 3 * 3_600_000; // 04:00, quiet hours
    s.review.runNow();
    expect(s.main.requests).toHaveLength(1);
    expect(s.review.state()).toMatchObject({ running: true, nextAt: iso(s.clock.now) });
    expect(() => s.review.runNow()).toThrow(new ReviewRefusal('It is already running.'));
    s.main.finish({ answer: 'The blog has a new post.' });
    await until(() => s.review.state().running === undefined);
    expect(s.lastDay()).toBe(MONDAY);
    expect(s.saved.attempts).toBeUndefined();
    expect(s.feed.rows[0]).toMatchObject({ kind: 'review', status: 'said', summary: 'The blog has a new post.' });
  });

  it('refuses Run now without a model or while main is busy', () => {
    expect(() => setup({ hasModel: false }).review.runNow()).toThrow(new ReviewRefusal('No model is set up.'));
    const s = setup();
    s.main.busy = true;
    expect(() => s.review.runNow()).toThrow(new ReviewRefusal('It cannot run right now; try again in a moment.'));
    s.main.busy = false;
    s.main.refuse = 'busy';
    expect(() => s.review.runNow()).toThrow(ReviewRefusal);
    // Refused, it is not running: a later Run now goes.
    s.main.refuse = undefined;
    s.review.runNow();
    expect(s.main.requests).toHaveLength(1);
  });

  it('with nothing to look at, Run now ends at once with a quiet row', async () => {
    const s = setup({ entries: [] });
    s.review.runNow();
    expect(s.main.requests).toHaveLength(0);
    await until(() => s.feed.rows.length === 1);
    expect(s.feed.rows[0]).toMatchObject({ kind: 'review', summary: 'Nothing to review' });
  });

  it('shows as a schedule row: every day at the first allowed hour, the review’s next and last run', () => {
    const row = heartbeatView({
      state: { nextAt: iso(TUESDAY_OPENS), lastAt: iso(OPENS), quiet: false, pending: 2 },
      paused: false,
      lastResult: 'Nothing to review',
      prefs: DEFAULTS,
      zone: LA,
      now: OPENS + 3_600_000,
    });
    expect(row).toEqual({
      title: HEARTBEAT_TITLE,
      when: 'Every day 07:00',
      ends: '',
      status: 'active',
      nextAt: iso(TUESDAY_OPENS),
      lastRunAt: iso(OPENS),
      lastResult: 'Nothing to review',
    });
    const paused = heartbeatView({
      state: { nextAt: iso(OPENS), quiet: false, pending: 0, running: true },
      paused: true,
      prefs: prefsWith('- Monday off', '- 09:30-21:00'),
      zone: LA,
      now: OPENS,
    });
    expect(paused).toEqual({
      title: HEARTBEAT_TITLE,
      when: 'Every day 09:30',
      ends: '',
      status: 'paused',
      running: true,
    });
  });
});

describe('saysSomething and plainText', () => {
  it('counts NO_REPLY alone as quiet, however it is dressed', () => {
    for (const quiet of [
      '',
      '  ',
      'NO_REPLY',
      ' NO_REPLY\n',
      'NO_REPLY.',
      '`NO_REPLY`',
      '**NO_REPLY**',
      '_NO_REPLY_',
      'no_reply',
      '"NO_REPLY"',
      String.raw`NO\_REPLY`,
      '> NO_REPLY',
    ])
      expect(saysSomething(quiet), quiet).toBe(false);
    for (const said of ['NO_REPLY — but the blog has a post', 'Nothing new.', 'NO REPLY needed? The blog posted.'])
      expect(saysSomething(said), said).toBe(true);
  });

  it('turns Markdown into plain text: link text, no emphasis, headings, list markers or backticks', () => {
    expect(
      plainText(
        [
          '## Morning',
          '',
          '- **LC 480** notes are in [Interview topic](#topic/topic-a).',
          '* `example.com` dropped to *$9* — see ![chart](https://x/c.png)',
          '1. Renew the ~~passport~~ passport',
          '> quoted',
          '```js',
          'let snake_case = 1;',
          '```',
        ].join('\n'),
      ),
    ).toBe(
      [
        'Morning',
        'LC 480 notes are in Interview topic.',
        'example.com dropped to $9 — see chart',
        'Renew the passport passport',
        'quoted',
        'let snake_case = 1;',
      ].join('\n'),
    );
    // Clipped after converting: a clip never cuts a link's Markdown in half.
    expect(plainText('See [a very long topic title](#topic/abc)')).toBe('See a very long topic title');
  });
});
