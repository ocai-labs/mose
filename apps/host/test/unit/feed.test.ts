// The feed over a real TranscriptStore and no model: every finished turn and run gets one Activity
// row, newest first; only a topic's kept task runs that found something and the user's finished topic turns are
// pending; main, reminders, quiet runs, stops and hand-backs are not; schedule and review turns are left to
// runFinished and the review; a scheduled run the user wrote into is one row; seen(topic) marks its pending rows seen
// (and a row ending while the user watches is born seen); a hand-back's continuation of a schedule's or the review's
// turn is recorded as a turn; summaries are clipped (to SUMMARY_MAX, and for pages to VIEW_SUMMARY_MAX, as plain text)
// and titles composed when read (a new topic's first row does not repeat its title, and shows the topic's name once
// it is named; a rename retitles every row); the table keeps the newest FEED_KEEP rows and view at
// most VIEW_MAX; everything survives a restart. A turn's row holds its detail (request, steps without thumbnails,
// reply) and a scheduled run's row its turn's; view leaves the detail out and detail(id) gives one row's (none for a
// row not kept); a kept turn that took a step gets a note in place, which Activity shows (an empty summary keeps the
// turn's) and the review does not read, and which leaves the review mark alone; no note leaves the row as it was, and
// a run's row replacing a noted turn row keeps the note.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type ActivityNote, type ActivityStep, MAIN } from '@mose/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TurnEndInfo } from '../../src/chat/conversation-deps.ts';
import { TranscriptStore } from '../../src/chat/transcript.ts';
import {
  FEED_KEEP,
  FeedLog,
  type FeedLogDeps,
  type FeedStore,
  SEEN_GRACE_MS,
  STEPS_MAX,
  SUMMARY_MAX,
  VIEW_MAX,
  VIEW_SUMMARY_MAX,
} from '../../src/review/feed.ts';
import type { RunFinished } from '../../src/schedules/types.ts';

const T0 = Date.parse('2026-12-07T01:00:00.000Z');
const TOPIC = 'topic-1';
const TITLES: Record<string, string> = { [MAIN]: 'Main chat', [TOPIC]: 'LeetCode', 'topic-2': 'Domains' };

const open: TranscriptStore[] = [];
const extra: DatabaseSync[] = [];
afterEach(() => {
  for (const store of open.splice(0)) store.close();
  for (const db of extra.splice(0)) db.close();
});

function setup(options: { path?: string; prune?: boolean; note?: FeedLogDeps['note'] } = {}) {
  const path = options.path ?? join(mkdtempSync(join(tmpdir(), 'mose-feed-')), 'transcript.db');
  const store = new TranscriptStore(path);
  open.push(store);
  let repo: FeedStore = store;
  if (options.prune) {
    // What feed-table.ts would do; a second connection on the same file stands in for it here.
    const db = new DatabaseSync(path);
    extra.push(db);
    repo = {
      addFeed: e => store.addFeed(e),
      feed: limit => store.feed(limit),
      feedEntry: id => store.feedEntry(id),
      pendingFeed: () => store.pendingFeed(),
      markFeed: (ids, mark) => store.markFeed(ids, mark),
      noteFeed: (id, note) => store.noteFeed(id, note),
      pendingIn: conversation => store.pendingIn(conversation),
      pruneFeed: keep =>
        void db
          .prepare('DELETE FROM feed WHERE id NOT IN (SELECT id FROM feed ORDER BY at DESC, rowid DESC LIMIT ?)')
          .run(keep),
    };
  }
  let now = T0;
  let changes = 0;
  const logs: string[] = [];
  const feed = new FeedLog({
    repo,
    isTopic: id => id !== MAIN,
    title: id => TITLES[id] ?? '',
    changed: () => void changes++,
    ...(options.note ? { note: options.note } : {}),
    now: () => now,
    log: line => void logs.push(line),
  });
  return {
    path,
    store,
    feed,
    logs,
    get changes() {
      return changes;
    },
    tick(ms = 60_000) {
      now += ms;
      return now;
    },
    iso: () => new Date(now).toISOString(),
  };
}

const run = (change: Partial<RunFinished> = {}): RunFinished => ({
  scheduleId: 's1',
  runId: 'r1',
  conversation: TOPIC,
  turnId: 't1',
  kind: 'task',
  title: 'Daily questions',
  status: 'done',
  summary: 'Three new questions.',
  at: '2026-12-07T01:00:00.000Z',
  manual: false,
  kept: true,
  ...change,
});

const turn = (change: Partial<TurnEndInfo> = {}): TurnEndInfo => ({
  dropped: false,
  startedBy: 'user',
  outcome: 'completed',
  answer: 'Here is the answer.',
  title: 'What is LC 480?',
  ...change,
});

describe('the feed: which rows the review reads', () => {
  it('marks a kept topic task run pending, with its row as Activity shows it', () => {
    const t = setup();
    t.feed.runFinished(run());
    expect(t.feed.view()).toEqual([
      {
        id: 'turn:t1',
        conversation: TOPIC,
        kind: 'run',
        title: 'LeetCode · Daily questions',
        summary: 'Three new questions.',
        at: '2026-12-07T01:00:00.000Z',
        status: 'done',
        turnId: 't1',
        scheduleId: 's1',
        kept: true,
        review: 'pending',
      },
    ]);
    expect(t.feed.pending().map(e => e.id)).toEqual(['turn:t1']);
    expect(t.changes).toBe(1);
  });

  it.each(['needs_user', 'blocked', 'failed'] as const)('marks a kept topic run that is %s pending', status => {
    const t = setup();
    t.feed.runFinished(run({ status }));
    expect(t.feed.pending()).toHaveLength(1);
    expect(t.feed.view()[0]?.status).toBe(status);
  });

  it('gives a no_change run a row that was not kept and is not pending', () => {
    const t = setup();
    t.feed.runFinished(run({ status: 'no_change', kept: false }));
    const [row] = t.feed.view();
    expect(row).toMatchObject({ kind: 'run', status: 'no_change', kept: false });
    expect(row).not.toHaveProperty('review');
    expect(t.feed.pending()).toEqual([]);
  });

  it('gives a run stopped before it started (skipped) an interrupted row, not pending', () => {
    const t = setup();
    t.feed.runFinished(run({ status: 'skipped', kept: false, summary: 'Stopped before it started' }));
    expect(t.feed.view()[0]).toMatchObject({ status: 'interrupted', kept: false });
    expect(t.feed.pending()).toEqual([]);
  });

  it('gives a reminder a row of its own (by run id), never pending', () => {
    const t = setup();
    const { turnId: _, ...reminder } = run({
      kind: 'reminder',
      status: 'sent',
      title: 'Drink water',
      summary: 'Water!',
    });
    t.feed.runFinished({ ...reminder, runId: 'r9' });
    const [row] = t.feed.view();
    expect(row).toMatchObject({ id: 'run:r9', kind: 'reminder', status: 'sent', title: 'LeetCode · Drink water' });
    expect(row).not.toHaveProperty('review');
    expect(row).not.toHaveProperty('turnId');
  });

  it("does not mark main's runs pending, and titles them by the schedule alone", () => {
    const t = setup();
    t.feed.runFinished(run({ conversation: MAIN, title: 'Domain price' }));
    const [row] = t.feed.view();
    expect(row).toMatchObject({ conversation: MAIN, title: 'Domain price', kept: true });
    expect(row).not.toHaveProperty('review');
  });

  it("marks the user's completed or failed topic turns pending, with the answer or the failure as summary", () => {
    const t = setup();
    t.feed.turnEnded(TOPIC, 'a', turn());
    t.tick();
    t.feed.turnEnded(TOPIC, 'b', turn({ outcome: 'failed', answer: '', detail: 'The model is unreachable' }));
    expect(t.feed.view()).toEqual([
      {
        id: 'turn:b',
        conversation: TOPIC,
        kind: 'turn',
        title: 'LeetCode · What is LC 480?',
        summary: 'The model is unreachable',
        at: new Date(T0 + 60_000).toISOString(),
        status: 'failed',
        turnId: 'b',
        kept: true,
        review: 'pending',
      },
      {
        id: 'turn:a',
        conversation: TOPIC,
        kind: 'turn',
        title: 'LeetCode · What is LC 480?',
        summary: 'Here is the answer.',
        at: new Date(T0).toISOString(),
        status: 'done',
        turnId: 'a',
        kept: true,
        review: 'pending',
      },
    ]);
    expect(t.feed.pending().map(e => e.id)).toEqual(['turn:a', 'turn:b']);
  });

  it('gives a stopped topic turn and a hand-back turn a row, not pending', () => {
    const t = setup();
    t.feed.turnEnded(TOPIC, 'a', turn({ outcome: 'interrupted' }));
    t.feed.turnEnded(TOPIC, 'b', turn({ startedBy: 'host', origin: { kind: 'handback' }, title: '' }));
    expect(t.feed.view().map(e => [e.id, e.status, e.review])).toEqual([
      ['turn:b', 'done', undefined],
      ['turn:a', 'interrupted', undefined],
    ]);
    expect(t.feed.view().find(e => e.id === 'turn:b')?.title).toBe('LeetCode');
    expect(t.feed.pending()).toEqual([]);
  });

  it("does not mark main's turns pending", () => {
    const t = setup();
    t.feed.turnEnded(MAIN, 'm', turn({ title: 'Hello' }));
    const [row] = t.feed.view();
    expect(row).toMatchObject({ conversation: MAIN, kind: 'turn', title: 'Hello', status: 'done', kept: true });
    expect(row).not.toHaveProperty('review');
  });

  it("titles a turn with no text (only images) by its conversation's title", () => {
    const t = setup();
    t.feed.turnEnded(MAIN, 'm', turn({ title: '' }));
    t.feed.turnEnded(TOPIC, 'x', turn({ title: '' }));
    expect(t.feed.view().map(e => e.title)).toEqual(['LeetCode', 'Main chat']);
  });

  it('ignores turns a schedule or the review started', () => {
    const t = setup();
    t.feed.turnEnded(
      TOPIC,
      's',
      turn({ startedBy: 'host', origin: { kind: 'schedule', scheduleId: 's1', runId: 'r1' } }),
    );
    t.feed.turnEnded(MAIN, 'v', turn({ startedBy: 'host', origin: { kind: 'review' }, dropped: true }));
    expect(t.feed.view()).toEqual([]);
    expect(t.changes).toBe(0);
  });

  it("records a hand-back's continuation of a scheduled run as a turn, pending in a topic", () => {
    const t = setup();
    const origin = { kind: 'schedule' as const, scheduleId: 's1', runId: 'r1' };
    t.feed.turnEnded(
      TOPIC,
      'c',
      turn({ startedBy: 'host', origin, continued: true, title: '', answer: 'Page 2 read.' }),
    );
    expect(t.feed.view()).toEqual([
      {
        id: 'turn:c',
        conversation: TOPIC,
        kind: 'turn',
        title: 'LeetCode',
        summary: 'Page 2 read.',
        at: new Date(T0).toISOString(),
        status: 'done',
        turnId: 'c',
        kept: true,
        review: 'pending',
      },
    ]);
  });

  it("records a hand-back's continuation of the review; a quiet one leaves no answer behind", () => {
    const t = setup();
    const host = { startedBy: 'host' as const, origin: { kind: 'review' as const }, continued: true as const };
    t.feed.turnEnded(MAIN, 'q', turn({ ...host, title: '', answer: '**NO_REPLY**', dropped: true }));
    t.tick();
    t.feed.turnEnded(MAIN, 's', turn({ ...host, title: '', answer: 'The blog has a new post.' }));
    expect(t.feed.view().map(e => [e.id, e.summary, e.kept, e.review])).toEqual([
      ['turn:s', 'The blog has a new post.', true, undefined],
      ['turn:q', '', false, undefined],
    ]);
  });

  it('does not mark a topic turn that completed with no answer pending (nothing to tell)', () => {
    const t = setup();
    t.feed.turnEnded(TOPIC, 'a', turn({ answer: '' }));
    expect(t.feed.view()[0]).toMatchObject({ id: 'turn:a', status: 'done' });
    expect(t.feed.view()[0]).not.toHaveProperty('review');
  });

  it('a review row with its turn id replaces the turn row of a review the user wrote into', () => {
    const t = setup();
    t.feed.turnEnded(MAIN, 'v', turn({ title: 'and the blog?' }));
    const row = t.feed.add({
      id: 'turn:v',
      conversation: MAIN,
      kind: 'review',
      title: 'Morning review',
      summary: 'Two notes.',
      at: t.iso(),
      status: 'said',
      kept: true,
      count: 2,
      turnId: 'v',
    });
    expect(row.id).toBe('turn:v');
    expect(t.feed.view()).toEqual([row]);
  });

  it('lists a scheduled run the user wrote into once, as the run', () => {
    const t = setup();
    // The user joined: the turn ends as theirs (no origin), then the run finishes.
    t.feed.turnEnded(TOPIC, 't1', turn({ title: 'actually check page 2' }));
    t.feed.runFinished(run());
    expect(t.feed.view()).toHaveLength(1);
    expect(t.feed.view()[0]).toMatchObject({ id: 'turn:t1', kind: 'run', scheduleId: 's1', review: 'pending' });
  });

  it('adds the review row with a fresh id, not pending unless asked', () => {
    const t = setup();
    const row = t.feed.add({
      conversation: MAIN,
      kind: 'review',
      title: 'Morning review',
      summary: 'Reviewed 2, nothing to say',
      at: t.iso(),
      status: 'quiet',
      kept: false,
      count: 2,
    });
    expect(row.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(t.feed.view()).toEqual([row]);
    expect(t.feed.pending()).toEqual([]);
    expect(t.changes).toBe(1);
  });

  it('markReviewed marks the given rows reviewed (once read they are no longer pending)', () => {
    const t = setup();
    t.feed.runFinished(run({ turnId: 'a' }));
    t.feed.runFinished(run({ turnId: 'b', at: '2026-12-07T01:01:00.000Z' }));
    t.feed.markReviewed(['turn:a', 'missing']);
    expect(t.feed.pending().map(e => e.id)).toEqual(['turn:b']);
    expect(t.feed.view().find(e => e.id === 'turn:a')?.review).toBe('reviewed');
    const before = t.changes;
    t.feed.markReviewed([]);
    expect(t.changes).toBe(before);
  });
});

describe('the feed: seen', () => {
  it("marks one topic's pending rows seen and leaves other topics and reviewed rows alone", () => {
    const t = setup();
    t.feed.runFinished(run({ turnId: 'a' }));
    t.feed.runFinished(run({ turnId: 'b', conversation: 'topic-2' }));
    t.feed.runFinished(run({ turnId: 'c' }));
    t.feed.markReviewed(['turn:c']);
    t.tick(SEEN_GRACE_MS + 1);
    const before = t.changes;
    t.feed.seen(TOPIC);
    expect(t.changes).toBe(before + 1);
    expect(t.feed.pending().map(e => e.id)).toEqual(['turn:b']);
    const marks = Object.fromEntries(t.feed.view().map(e => [e.id, e.review]));
    expect(marks).toEqual({ 'turn:a': 'seen', 'turn:b': 'pending', 'turn:c': 'reviewed' });
  });

  it('changes nothing for main or a topic with nothing pending', () => {
    const t = setup();
    t.feed.turnEnded(MAIN, 'm', turn());
    const before = t.changes;
    t.feed.seen(MAIN);
    t.feed.seen(TOPIC);
    expect(t.changes).toBe(before);
  });

  it('a row that ends while the user watches the topic is born seen; later ones are pending again', () => {
    const t = setup();
    t.feed.seen(TOPIC);
    t.tick(SEEN_GRACE_MS);
    t.feed.turnEnded(TOPIC, 'a', turn());
    t.tick(1);
    t.feed.turnEnded(TOPIC, 'b', turn());
    expect(t.feed.view().map(e => [e.id, e.review])).toEqual([
      ['turn:b', 'pending'],
      ['turn:a', 'seen'],
    ]);
  });
});

describe('the feed: order, limits and text', () => {
  it('lists newest first and view returns at most VIEW_MAX', () => {
    const t = setup();
    for (let i = 0; i < VIEW_MAX + 5; i++) {
      t.feed.turnEnded(MAIN, `t${i}`, turn({ title: `turn ${i}` }));
      t.tick(1000);
    }
    expect(t.feed.view()).toHaveLength(VIEW_MAX);
    expect(t.feed.view(1000)).toHaveLength(VIEW_MAX);
    expect(t.feed.view(3).map(e => e.id)).toEqual(['turn:t104', 'turn:t103', 'turn:t102']);
    expect(t.feed.view(0)).toHaveLength(1);
  });

  it('orders a run by when it finished among turns', () => {
    const t = setup();
    t.feed.turnEnded(MAIN, 'early', turn());
    t.tick(120_000);
    t.feed.turnEnded(MAIN, 'late', turn());
    t.feed.runFinished(run({ at: new Date(T0 + 60_000).toISOString() }));
    expect(t.feed.view().map(e => e.id)).toEqual(['turn:late', 'turn:t1', 'turn:early']);
  });

  it(`keeps the newest ${FEED_KEEP} rows when the repo can prune`, () => {
    const t = setup({ prune: true });
    for (let i = 0; i < FEED_KEEP + 3; i++) {
      t.feed.turnEnded(MAIN, `t${i}`, turn());
      t.tick(1000);
    }
    const db = new DatabaseSync(t.path);
    const rows = db.prepare('SELECT id FROM feed ORDER BY at').all() as { id: string }[];
    db.close();
    expect(rows).toHaveLength(FEED_KEEP);
    expect(rows[0]?.id).toBe('turn:t3');
  });

  it('keeps summaries to SUMMARY_MAX characters for the review, and gives pages VIEW_SUMMARY_MAX', () => {
    const t = setup();
    t.feed.runFinished(run({ summary: 'x'.repeat(SUMMARY_MAX + 50) }));
    t.feed.turnEnded(TOPIC, 'a', turn({ answer: `  ${'y'.repeat(SUMMARY_MAX)}  ` }));
    const pending = t.feed.pending();
    for (const e of pending) expect(e.summary.length).toBe(SUMMARY_MAX);
    expect(pending.find(e => e.kind === 'run')?.summary.endsWith('…')).toBe(true);
    expect(pending.find(e => e.kind === 'turn')?.summary).toBe('y'.repeat(SUMMARY_MAX));
    for (const e of t.feed.view()) {
      expect(e.summary.length).toBe(VIEW_SUMMARY_MAX);
      expect(e.summary.endsWith('…')).toBe(true);
    }
    t.feed.turnEnded(MAIN, 'short', turn({ answer: 'Short.' }));
    expect(t.feed.view()[0]?.summary).toBe('Short.');
  });

  it('gives pages plain text (converted before the clip), while the review reads the stored Markdown', () => {
    const t = setup();
    const answer = `**Unprivileged users** can [read it](https://example.com/a). ${'`x` '.repeat(400)}`;
    t.feed.turnEnded(TOPIC, 'a', turn({ answer }));
    const shown = t.feed.view()[0]!.summary;
    expect(shown.startsWith('Unprivileged users can read it. x x')).toBe(true);
    expect(shown).not.toMatch(/[*`[\]]/u);
    expect(shown.length).toBe(VIEW_SUMMARY_MAX);
    expect(t.feed.pending()[0]?.summary).toBe(answer.trim());
  });

  it("does not repeat a new topic's title (its first message) in its first row", () => {
    const t = setup();
    const first = 'Find the median of a sliding window';
    TITLES['topic-3'] = first;
    t.feed.turnEnded('topic-3', 'a', turn({ title: first }));
    // Both clipped, to different lengths: the turn title to 80, the topic's to 120.
    const long = `${'word '.repeat(40).trim()}`;
    TITLES['topic-4'] = `${long.slice(0, 119)}…`;
    t.feed.turnEnded('topic-4', 'b', turn({ title: `${long.slice(0, 79)}…` }));
    expect(t.feed.view().map(e => e.title)).toEqual([`${long.slice(0, 119)}…`, first]);
    // Named after that turn: its row (and every later one) shows the name, then its own title.
    TITLES['topic-3'] = 'Sliding window median';
    t.feed.turnEnded('topic-3', 'c', turn({ title: first }));
    expect(t.feed.view().map(e => e.title)).toEqual([
      'Sliding window median · Find the median of a sliding window',
      `${long.slice(0, 119)}…`,
      'Sliding window median · Find the median of a sliding window',
    ]);
  });

  it("shows a topic's current name on every row: renamed() sends Activity again, and the review reads it too", () => {
    const t = setup();
    TITLES['topic-5'] = 'Domains';
    t.feed.runFinished(run({ conversation: 'topic-5', title: 'Domain price' }));
    t.feed.turnEnded('topic-5', 'a', turn({ title: 'Is example.com cheaper?' }));
    const before = t.changes;
    TITLES['topic-5'] = 'Domain watch';
    t.feed.renamed('topic-5');
    expect(t.changes).toBe(before + 1);
    expect(t.feed.view().map(e => e.title)).toEqual([
      'Domain watch · Is example.com cheaper?',
      'Domain watch · Domain price',
    ]);
    expect(t.feed.pending().map(e => e.title)).toEqual([
      'Domain watch · Domain price',
      'Domain watch · Is example.com cheaper?',
    ]);
    // Main has no name in front; renaming it changes nothing.
    t.feed.renamed(MAIN);
    expect(t.changes).toBe(before + 1);
  });

  it('shows a row written with its topic name already in front (before titles were composed when read) as stored', () => {
    const t = setup();
    const row = { conversation: TOPIC, kind: 'turn', summary: '', at: t.iso(), status: 'done', kept: true } as const;
    t.store.addFeed({ ...row, id: 'old', title: 'LeetCode · Old row' });
    expect(t.feed.view()[0]?.title).toBe('LeetCode · Old row');
  });

  it('logs and swallows a failure in a hook', () => {
    const t = setup();
    t.store.close();
    open.splice(open.indexOf(t.store), 1);
    expect(() => t.feed.runFinished(run())).not.toThrow();
    expect(() => t.feed.turnEnded(TOPIC, 'a', turn())).not.toThrow();
    expect(() => t.feed.seen(TOPIC)).not.toThrow();
    expect(t.logs).toHaveLength(3);
    expect(t.logs[0]).toMatch(/^\[feed\] recording a run failed/);
  });
});

const step = (id: string, change: Partial<ActivityStep> = {}): ActivityStep => ({
  id,
  tool: 'browser_navigate',
  done: true,
  success: true,
  presentation: { title: 'Open page', url: 'https://example.test/', status: 'done' },
  ...change,
});

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};

const NOTE: ActivityNote = {
  title: 'Look up LC 480',
  summary: 'Found the problem and its hard part.',
  lines: [{ ids: ['s1'], text: 'Opened the problem page', ok: true }],
};

describe('the feed: detail and task notes', () => {
  it('fills a turn row with its request, its steps (no thumbnails, at most STEPS_MAX) and its reply', () => {
    const t = setup();
    const shot = step('s2', { presentation: { title: 'Screenshot', thumbnail: 'data:image/jpeg;base64,AAAA' } });
    t.feed.turnEnded(TOPIC, 'a', turn({ request: 'What is\nLC 480?', steps: [step('s1'), shot] }));
    expect(t.feed.detail('turn:a')).toEqual({
      request: 'What is\nLC 480?',
      steps: [step('s1'), step('s2', { presentation: { title: 'Screenshot' } })],
      reply: 'Here is the answer.',
    });
    const many = Array.from({ length: STEPS_MAX + 5 }, (_, n) => step(`m${n}`));
    t.feed.turnEnded(TOPIC, 'b', turn({ steps: many, answer: '**NO_REPLY**' }));
    const detail = t.feed.detail('turn:b');
    expect(detail?.steps).toHaveLength(STEPS_MAX);
    expect(detail).not.toHaveProperty('reply');
    expect(detail).not.toHaveProperty('request');
  });

  it('leaves the detail out of every row pages get; detail gives one row, and none for a row not kept', () => {
    const t = setup({ prune: true });
    t.feed.turnEnded(TOPIC, 'a', turn({ request: 'What is LC 480?', steps: [step('s1')] }));
    const [row] = t.feed.view();
    expect(row).toEqual({
      id: 'turn:a',
      conversation: TOPIC,
      kind: 'turn',
      title: 'LeetCode · What is LC 480?',
      summary: 'Here is the answer.',
      at: t.iso(),
      status: 'done',
      turnId: 'a',
      kept: true,
      review: 'pending',
      took: { steps: 1, browser: true, failed: false },
    });
    expect(t.feed.pending()[0]).toMatchObject({ request: 'What is LC 480?', steps: [step('s1')] });
    expect(t.feed.detail('turn:nope')).toBeUndefined();
    // Pruned: the row and its detail are gone.
    for (let n = 0; n < FEED_KEEP; n++) {
      t.tick(1);
      t.feed.turnEnded(MAIN, `m${n}`, turn());
    }
    expect(t.feed.detail('turn:a')).toBeUndefined();
    expect(t.feed.detail(`turn:m${FEED_KEEP - 1}`)).toEqual({ reply: 'Here is the answer.' });
  });

  it("gives pages only `took` of a row's steps: how many, whether one used the browser, whether one failed", () => {
    const t = setup();
    t.feed.turnEnded(MAIN, 'none', turn());
    t.tick();
    const plain = { tool: 'files_read', presentation: { title: 'Read file', status: 'done' as const } };
    t.feed.turnEnded(MAIN, 'web', turn({ steps: [step('s1', plain), step('s2')] }));
    t.tick();
    const stopped = step('s3', { tool: 'browser.click', success: false, presentation: { status: 'cancelled' } });
    t.feed.turnEnded(MAIN, 'stopped', turn({ steps: [stopped] }));
    t.tick();
    t.feed.turnEnded(
      MAIN,
      'bad',
      turn({ steps: [step('s4', { ...plain, success: false }), step('s5', { ...plain, done: false })] }),
    );
    const took = Object.fromEntries(t.feed.view().map(row => [row.turnId, row.took]));
    expect(took).toEqual({
      none: undefined,
      web: { steps: 2, browser: true, failed: false },
      stopped: { steps: 1, browser: true, failed: false },
      bad: { steps: 2, browser: false, failed: true },
    });
    expect(t.feed.view().find(row => row.turnId === 'none')).not.toHaveProperty('took');
  });

  it("gives a scheduled run's row its turn's detail (also when the user wrote into it); a reminder gets none", () => {
    const t = setup();
    const origin = { kind: 'schedule' as const, scheduleId: 's1', runId: 'r1' };
    t.feed.turnEnded(
      TOPIC,
      't1',
      turn({ startedBy: 'host', origin, title: '', steps: [step('s1')], answer: 'Three.' }),
    );
    t.feed.runFinished(run());
    expect(t.feed.view()).toEqual([expect.objectContaining({ id: 'turn:t1', kind: 'run' })]);
    expect(t.feed.detail('turn:t1')).toEqual({ steps: [step('s1')], reply: 'Three.' });
    t.feed.turnEnded(TOPIC, 't2', turn({ request: 'and LC 146?', steps: [step('s2')] }));
    t.feed.runFinished(run({ runId: 'r2', turnId: 't2' }));
    expect(t.feed.view().find(e => e.id === 'turn:t2')).toMatchObject({ kind: 'run' });
    expect(t.feed.detail('turn:t2')).toMatchObject({ request: 'and LC 146?', steps: [step('s2')] });
    const { turnId: _, ...reminder } = run({ kind: 'reminder', status: 'sent', runId: 'r3' });
    t.feed.runFinished(reminder);
    expect(t.feed.detail('run:r3')).toEqual({});
  });

  it('asks for a note only for a kept turn that took a step', async () => {
    const note = vi.fn(async () => NOTE);
    const t = setup({ note });
    t.feed.turnEnded(TOPIC, 'plain', turn());
    t.feed.turnEnded(TOPIC, 'quiet', turn({ dropped: true, steps: [step('s1')] }));
    const origin = { kind: 'schedule' as const, scheduleId: 's1', runId: 'r1' };
    t.feed.turnEnded(TOPIC, 'run', turn({ startedBy: 'host', origin, steps: [step('s1')] }));
    t.feed.runFinished(run({ turnId: 'run' }));
    t.feed.add({ conversation: MAIN, kind: 'review', title: '', summary: '', at: t.iso(), status: 'said', kept: true });
    expect(note).not.toHaveBeenCalled();
    t.feed.turnEnded(TOPIC, 'a', turn({ request: 'What is LC 480?', steps: [step('s1')] }));
    expect(note).toHaveBeenCalledTimes(1);
    expect(note).toHaveBeenCalledWith({
      request: 'What is LC 480?',
      steps: [step('s1')],
      reply: 'Here is the answer.',
      status: 'done',
    });
  });

  it("sets the note in place: Activity shows its title and summary, the review keeps the turn's, the mark stays", async () => {
    const written = deferred<ActivityNote | undefined>();
    const t = setup({ note: () => written.promise });
    t.feed.turnEnded(TOPIC, 'a', turn({ steps: [step('s1')] }));
    t.feed.turnEnded(TOPIC, 'b', turn({ steps: [step('s2')] }));
    // Read before the note lands: a late note must not make it pending again.
    t.feed.markReviewed(['turn:a']);
    const changes = t.changes;
    written.resolve(NOTE);
    await written.promise;
    await Promise.resolve();
    expect(t.changes).toBe(changes + 2);
    const a = t.feed.view().find(e => e.id === 'turn:a');
    expect(a).toMatchObject({
      title: 'LeetCode · Look up LC 480',
      summary: 'Found the problem and its hard part.',
      review: 'reviewed',
      note: { title: NOTE.title, summary: NOTE.summary },
    });
    expect(a?.note).not.toHaveProperty('lines');
    expect(t.feed.detail('turn:a')).toEqual({ steps: [step('s1')], reply: 'Here is the answer.', lines: NOTE.lines });
    expect(t.feed.pending()).toEqual([
      expect.objectContaining({ id: 'turn:b', title: 'LeetCode · What is LC 480?', summary: 'Here is the answer.' }),
    ]);
  });

  it("keeps a run row's own title and report when its turn's note lands on it", async () => {
    const written = deferred<ActivityNote | undefined>();
    const t = setup({ note: () => written.promise });
    t.feed.turnEnded(TOPIC, 't1', turn({ request: 'also LC 146', steps: [step('s1')] }));
    t.feed.runFinished(run());
    written.resolve(NOTE);
    await written.promise;
    await Promise.resolve();
    expect(t.feed.view()[0]).toMatchObject({
      kind: 'run',
      title: 'LeetCode · Daily questions',
      summary: 'Three new questions.',
      note: { title: NOTE.title, summary: NOTE.summary },
    });
    expect(t.feed.detail('turn:t1')?.lines).toEqual(NOTE.lines);
  });

  it("keeps a turn row's note when its run's row replaces it after the note landed", async () => {
    const written = deferred<ActivityNote | undefined>();
    const t = setup({ note: () => written.promise });
    // The user wrote into a scheduled run: their turn's row is written and its note asked for.
    t.feed.turnEnded(TOPIC, 't1', turn({ request: 'also LC 146', steps: [step('s1')] }));
    written.resolve(NOTE);
    await written.promise;
    await Promise.resolve();
    t.feed.runFinished(run());
    expect(t.feed.view()[0]).toMatchObject({ id: 'turn:t1', kind: 'run', note: { title: NOTE.title } });
    expect(t.feed.detail('turn:t1')).toMatchObject({ request: 'also LC 146', lines: NOTE.lines });
    // A replacement that brings its own note keeps that one.
    const other = { ...NOTE, title: 'Another note', lines: [] };
    t.feed.add({ ...t.store.feedEntry('turn:t1')!, note: other });
    expect(t.store.feedEntry('turn:t1')?.note).toEqual(other);
  });

  it("keeps the turn's summary when the note's summary is empty", async () => {
    const written = deferred<ActivityNote | undefined>();
    const t = setup({ note: () => written.promise });
    t.feed.turnEnded(TOPIC, 'a', turn({ steps: [step('s1')] }));
    written.resolve({ ...NOTE, summary: '' });
    await written.promise;
    await Promise.resolve();
    expect(t.feed.view()[0]).toMatchObject({ title: 'LeetCode · Look up LC 480', summary: 'Here is the answer.' });
  });

  it('leaves the row as it was when no note is written, or the call throws (logged)', async () => {
    const results: (() => Promise<ActivityNote | undefined>)[] = [
      async () => undefined,
      async () => {
        throw new Error('boom');
      },
    ];
    const t = setup({ note: () => results.shift()!() });
    t.feed.turnEnded(TOPIC, 'a', turn({ steps: [step('s1')] }));
    t.feed.turnEnded(TOPIC, 'b', turn({ steps: [step('s2')] }));
    const before = t.feed.view();
    const changes = t.changes;
    await new Promise(resolve => setImmediate(resolve));
    expect(t.feed.view()).toEqual(before);
    expect(before.map(e => [e.title, e.note])).toEqual([
      ['LeetCode · What is LC 480?', undefined],
      ['LeetCode · What is LC 480?', undefined],
    ]);
    expect(t.changes).toBe(changes);
    expect(t.logs).toEqual(['[feed] noting a turn failed: boom']);
  });
});

describe('the feed: restart', () => {
  it('keeps rows and their marks across a restart', () => {
    const first = setup();
    first.feed.runFinished(run({ turnId: 'a' }));
    first.feed.runFinished(run({ turnId: 'b', conversation: 'topic-2' }));
    first.feed.turnEnded(MAIN, 'm', turn());
    first.tick(SEEN_GRACE_MS + 1);
    first.feed.seen(TOPIC);
    const before = first.feed.view();
    first.store.close();
    open.splice(open.indexOf(first.store), 1);

    const second = setup({ path: first.path });
    expect(second.feed.view()).toEqual(before);
    expect(second.feed.pending().map(e => e.id)).toEqual(['turn:b']);
    second.feed.markReviewed(['turn:b']);
    expect(second.feed.pending()).toEqual([]);
  });
});
