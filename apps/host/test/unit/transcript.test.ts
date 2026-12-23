// The transcript's reads for the memory loop: messages and items from a point on, item positions, turns that
// used the browser, JSON meta and the window divider; over a file and in memory, one conversation not seeing another.
// Also the schedule store and the feed.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type ChatItem, MAIN } from '@mose/protocol';
import type { ModelMessage } from 'ai';
import { describe, expect, it } from 'vitest';
import { TranscriptStore } from '../../src/chat/transcript.ts';
import type { FeedEntry } from '../../src/review/types.ts';
import type { Schedule, ScheduleRun } from '../../src/schedules/types.ts';

const file = () => join(mkdtempSync(join(tmpdir(), 'mose-transcript-')), 'transcript.db');
const user = (text: string): ModelMessage => ({ role: 'user', content: text });
const at = '2026-12-07T10:00:00.000Z';
const schedule = (id: string, change: Partial<Schedule> = {}): Schedule => ({
  id,
  conversation: MAIN,
  kind: 'task',
  title: `Task ${id}`,
  prompt: 'Check the page.',
  when: { type: 'daily', time: '09:00', days: [1, 2, 3] },
  status: 'active',
  nextAt: '2026-12-08T01:00:00.000Z',
  runCount: 0,
  createdAt: at,
  updatedAt: at,
  zone: 'Asia/Shanghai',
  ...change,
});
const runOf = (id: string, scheduleId: string, when: string, change: Partial<ScheduleRun> = {}): ScheduleRun => ({
  id,
  scheduleId,
  conversation: MAIN,
  at: when,
  slot: when,
  n: 1,
  manual: false,
  late: false,
  ...change,
});
const minute = (n: number) => `2026-12-07T10:${String(n).padStart(2, '0')}:00.000Z`;

describe.each([
  ['in memory', () => ':memory:'],
  ['in a file', file],
])('the transcript %s', (_name, where) => {
  const open = () => {
    const db = new TranscriptStore(where());
    db.createTopic('topic-1', 'Other');
    return { db, main: db.forConversation(MAIN), topic: db.forConversation('topic-1') };
  };

  it('gives the model messages from a seq on, and the newest seq', () => {
    const { main, topic } = open();
    expect(main.lastMessageSeq()).toBe(0);
    expect(main.messagesFrom(0)).toEqual([]);
    main.appendMessages('t1', [user('one'), user('two')]);
    topic.appendMessages('t2', [user('elsewhere')]);
    const start = main.lastMessageSeq();
    main.appendMessages('t3', [user('three'), user('four')]);
    expect(main.messagesFrom(start)).toEqual([user('two'), user('three'), user('four')]);
    expect(main.messagesFrom(main.lastMessageSeq() + 1)).toEqual([]);
    expect(main.messagesFrom(0)).toEqual(main.messages());
    expect(main.lastMessageSeq()).toBeGreaterThan(topic.lastMessageSeq());
    expect(topic.messagesFrom(0)).toEqual([user('elsewhere')]);
  });

  it('gives the items after a seq, with their seq, and where an item sits', () => {
    const { main, topic } = open();
    const a: ChatItem = { id: 'a', kind: 'user', text: 'first', at };
    const b: ChatItem = { id: 'b', kind: 'notice', text: 'between', at };
    const c: ChatItem = { id: 'c', kind: 'user', text: 'last', at };
    main.upsertItem(a);
    topic.upsertItem({ id: 'x', kind: 'notice', text: 'elsewhere', at });
    main.upsertItem(b);
    main.upsertItem(c);
    const seqA = main.itemSeq('a')!;
    expect(seqA).toBeGreaterThan(0);
    expect(main.itemSeq('x')).toBeUndefined();
    expect(main.itemSeq('missing')).toBeUndefined();
    expect(main.itemsAfter(seqA)).toEqual([
      { seq: main.itemSeq('b'), item: b },
      { seq: main.itemSeq('c'), item: c },
    ]);
    expect(main.itemsAfter(0).map(entry => entry.item.id)).toEqual(['a', 'b', 'c']);
    // An update keeps the item's place.
    main.upsertItem({ ...a, text: 'first, edited' });
    expect(main.itemSeq('a')).toBe(seqA);
    expect(main.itemsAfter(main.itemSeq('c')!)).toEqual([]);
  });

  it('records which turns used the browser, per conversation', () => {
    const { main, topic } = open();
    main.beginTurn('t1');
    main.beginTurn('t2');
    topic.beginTurn('t3');
    expect(main.browserTurns()).toEqual(new Set());
    main.markBrowserUsed('t2');
    main.markBrowserUsed('t2');
    topic.markBrowserUsed('t3');
    expect(main.browserTurns()).toEqual(new Set(['t2']));
    expect(topic.browserTurns()).toEqual(new Set(['t3']));
    main.endTurn('t2', 'completed');
    expect(main.browserTurns()).toEqual(new Set(['t2']));
  });

  it('keeps JSON meta per conversation', () => {
    const { main, topic } = open();
    expect(main.getJson('window')).toBeUndefined();
    main.setJson('window', { startSeq: 12, items: ['a'] });
    expect(main.getJson<{ startSeq: number; items: string[] }>('window')).toEqual({ startSeq: 12, items: ['a'] });
    expect(main.getMeta('window')).toBe('{"startSeq":12,"items":["a"]}');
    expect(topic.getJson('window')).toBeUndefined();
    main.setJson('window', undefined);
    expect(main.getJson('window')).toBeUndefined();
  });

  it('stores a window divider and pages show it', () => {
    const { main } = open();
    const divider: ChatItem = { id: 'window-1', kind: 'window', at, summary: 'We planned the trip.' };
    main.upsertItem({ id: 'u', kind: 'user', text: 'hi', at });
    main.upsertItem(divider);
    main.upsertItem({ id: 'w2', kind: 'window', at });
    expect(main.item('window-1')).toEqual(divider);
    expect(main.page().items.map(item => item.kind)).toEqual(['user', 'window', 'window']);
    expect(main.page().items[1]).toEqual(divider);
    expect(main.page('w2').items.at(-1)).toEqual(divider);
  });
});

describe('the transcript as the schedule store', () => {
  it('keeps schedules across a reopen, each in the order first saved, with every field', () => {
    const path = file();
    const db = new TranscriptStore(path);
    const a = schedule('a', { until: '2026-12-31T15:59:00.000Z', maxRuns: 5, lastStatus: 'no_change' });
    const b = schedule('b', {
      kind: 'reminder',
      message: 'Drink water',
      when: { type: 'once', at: '2026-12-07 18:00' },
    });
    db.save(a);
    db.save(b);
    const paused = { ...a, status: 'paused' as const, runCount: 2, updatedAt: minute(5) };
    delete paused.nextAt;
    db.save(paused);
    db.close();
    const reopened = new TranscriptStore(path);
    expect(reopened.load()).toEqual([paused, b]);
    reopened.remove('a');
    expect(reopened.load()).toEqual([b]);
    reopened.close();
  });

  it('records runs: newest first by limit, given oldest first; open ones; by turn; ended with a patch', () => {
    const path = file();
    const db = new TranscriptStore(path);
    db.save(schedule('a'));
    db.save(schedule('b'));
    db.addRun(runOf('r1', 'a', minute(1)));
    db.addRun(runOf('r3', 'b', minute(3), { manual: true }));
    db.addRun(runOf('r2', 'a', minute(2), { n: 2, late: true }));
    db.addRun(runOf('r4', 'a', minute(4), { n: 3 }));
    expect(db.runs('a', 2).map(r => r.id)).toEqual(['r2', 'r4']);
    expect(db.runs('a', 10).map(r => r.id)).toEqual(['r1', 'r2', 'r4']);
    expect(db.runs('missing', 10)).toEqual([]);
    expect(db.recentRuns(3).map(r => r.id)).toEqual(['r2', 'r3', 'r4']);
    expect(db.openRuns().map(r => r.id)).toEqual(['r1', 'r2', 'r3', 'r4']);

    db.endRun('r1', { status: 'sent', endedAt: minute(1) });
    db.endRun('r2', { turnId: 'turn-2' });
    db.endRun('missing', { status: 'done' });
    expect(db.runByTurn('turn-2')).toEqual(runOf('r2', 'a', minute(2), { n: 2, late: true, turnId: 'turn-2' }));
    expect(db.runByTurn('turn-x')).toBeUndefined();
    db.endRun('r2', { status: 'no_change', result: 'Nothing new.', endedAt: minute(6) });
    expect(db.openRuns().map(r => r.id)).toEqual(['r3', 'r4']);
    db.close();

    const reopened = new TranscriptStore(path);
    expect(reopened.runs('a', 10)).toEqual([
      runOf('r1', 'a', minute(1), { status: 'sent', endedAt: minute(1) }),
      runOf('r2', 'a', minute(2), {
        n: 2,
        late: true,
        turnId: 'turn-2',
        status: 'no_change',
        result: 'Nothing new.',
        endedAt: minute(6),
      }),
      runOf('r4', 'a', minute(4), { n: 3 }),
    ]);
    expect(reopened.runByTurn('turn-2')?.status).toBe('no_change');
    reopened.remove('a');
    expect(reopened.runs('a', 10)).toEqual([]);
    expect(reopened.recentRuns(10).map(r => r.id)).toEqual(['r3']);
    reopened.close();
  });

  it('deletes a topic with its schedules and their runs, leaving the others', () => {
    const db = new TranscriptStore(file());
    db.createTopic('topic-1', 'Watch');
    db.save(schedule('main-task'));
    db.save(schedule('topic-task', { conversation: 'topic-1' }));
    db.addRun(runOf('r1', 'main-task', minute(1)));
    db.addRun(runOf('r2', 'topic-task', minute(2), { conversation: 'topic-1', turnId: 't2' }));
    db.deleteConversation('topic-1');
    expect(db.load().map(s => s.id)).toEqual(['main-task']);
    expect(db.recentRuns(10).map(r => r.id)).toEqual(['r1']);
    expect(db.runByTurn('t2')).toBeUndefined();
    db.close();
  });
});

const entry = (id: string, when: string, change: Partial<FeedEntry> = {}): FeedEntry => ({
  id,
  conversation: 'topic-1',
  kind: 'run',
  title: `Run ${id}`,
  summary: 'Three new questions.',
  at: when,
  status: 'done',
  scheduleId: 's1',
  turnId: `turn-${id}`,
  kept: true,
  review: 'pending',
  ...change,
});

describe('the transcript as the feed', () => {
  it('keeps entries across a reopen with every field: newest first by limit, pending oldest first', () => {
    const path = file();
    const db = new TranscriptStore(path);
    const quiet = entry('f0', minute(0), {
      kind: 'review',
      conversation: MAIN,
      status: 'quiet',
      kept: false,
      count: 2,
    });
    delete quiet.review;
    delete quiet.scheduleId;
    delete quiet.turnId;
    db.addFeed(entry('f1', minute(1)));
    db.addFeed(entry('f3', minute(3), { conversation: 'topic-2', kind: 'turn', status: 'failed' }));
    db.addFeed(entry('f2', minute(2)));
    db.addFeed(quiet);
    db.close();

    const reopened = new TranscriptStore(path);
    expect(reopened.feed(10)).toEqual([
      entry('f3', minute(3), { conversation: 'topic-2', kind: 'turn', status: 'failed' }),
      entry('f2', minute(2)),
      entry('f1', minute(1)),
      quiet,
    ]);
    expect(reopened.feed(2).map(e => e.id)).toEqual(['f3', 'f2']);
    expect(reopened.pendingFeed().map(e => e.id)).toEqual(['f1', 'f2', 'f3']);
    expect(reopened.pendingIn('topic-1')).toEqual(['f1', 'f2']);
    expect(reopened.pendingIn('topic-2')).toEqual(['f3']);
    expect(reopened.pendingIn(MAIN)).toEqual([]);
    // The same id replaces the entry.
    reopened.addFeed(entry('f1', minute(1), { summary: 'Four new questions.' }));
    expect(reopened.feed(10).find(e => e.id === 'f1')?.summary).toBe('Four new questions.');
    expect(reopened.feed(10)).toHaveLength(4);
    reopened.close();
  });

  it('marks entries reviewed or seen: out of pending, the mark in the entry, kept across a reopen', () => {
    const path = file();
    const db = new TranscriptStore(path);
    db.addFeed(entry('f1', minute(1)));
    db.addFeed(entry('f2', minute(2)));
    db.addFeed(entry('f3', minute(3), { conversation: 'topic-2' }));
    db.markFeed([], 'seen');
    db.markFeed(['f1', 'missing'], 'seen');
    db.markFeed(['f3'], 'reviewed');
    expect(db.pendingFeed().map(e => e.id)).toEqual(['f2']);
    expect(db.pendingIn('topic-1')).toEqual(['f2']);
    expect(db.pendingIn('topic-2')).toEqual([]);
    db.close();
    const reopened = new TranscriptStore(path);
    expect(reopened.feed(10)).toEqual([
      entry('f3', minute(3), { conversation: 'topic-2', review: 'reviewed' }),
      entry('f2', minute(2)),
      entry('f1', minute(1), { review: 'seen' }),
    ]);
    reopened.close();
  });

  it('deletes a topic with its feed entries, leaving the others', () => {
    const db = new TranscriptStore(file());
    db.createTopic('topic-1', 'Watch');
    db.addFeed(entry('f1', minute(1)));
    db.addFeed(entry('f2', minute(2), { conversation: MAIN, kind: 'review', status: 'said' }));
    db.deleteConversation('topic-1');
    expect(db.feed(10).map(e => e.id)).toEqual(['f2']);
    expect(db.pendingIn('topic-1')).toEqual([]);
    db.close();
  });
});

describe('dropping a turn', () => {
  it("deletes only that turn's messages, items and record", () => {
    const db = new TranscriptStore(file());
    db.createTopic('topic-1', 'Other');
    const main = db.forConversation(MAIN);
    const topic = db.forConversation('topic-1');
    main.beginTurn('keep');
    main.appendMessages('keep', [user('kept')]);
    main.upsertItem({ id: 'k', kind: 'agent', turnId: 'keep', text: 'kept', phase: 'final_answer', done: true, at });
    main.endTurn('keep', 'completed');
    main.beginTurn('drop');
    main.appendMessages('drop', [user('run prompt')]);
    main.upsertItem({ id: 'run-1', kind: 'run', scheduleId: 'a', title: 'Watch', turnId: 'drop', at, n: 1 });
    main.upsertItem({
      id: 'd',
      kind: 'agent',
      turnId: 'drop',
      text: 'Nothing new.',
      phase: 'final_answer',
      done: true,
      at,
    });
    main.upsertItem({ id: 'reminder', kind: 'reminder', scheduleId: 'b', title: 'Water', text: 'Drink water', at });
    main.endTurn('drop', 'completed');
    // Another conversation's rows with the same turn id are not touched.
    topic.appendMessages('drop', [user('elsewhere')]);

    main.deleteTurn('drop');
    expect(main.messages()).toEqual([user('kept')]);
    expect(main.page().items.map(item => item.id)).toEqual(['k', 'reminder']);
    expect(main.hasTurn('drop')).toBe(false);
    expect(main.lastTurn()?.id).toBe('keep');
    expect(topic.messages()).toEqual([user('elsewhere')]);
    db.close();
  });
});

describe('a pending input', () => {
  it('keeps the origin of the host turn it starts; a user input has none', () => {
    const path = file();
    const db = new TranscriptStore(path);
    const main = db.forConversation(MAIN);
    const message = { role: 'user', content: 'Check the page.' } as const;
    main.addPending({ id: 'p1', turnId: 't1', message, origin: { kind: 'schedule', scheduleId: 'a', runId: 'r1' } });
    main.addPending({ id: 'p2', turnId: 't1', message });
    main.addPending({ id: 'p3', turnId: 't2', message, origin: { kind: 'review' } });
    db.close();
    const reopened = new TranscriptStore(path).forConversation(MAIN);
    expect(reopened.pending()).toEqual([
      { id: 'p1', turnId: 't1', message, origin: { kind: 'schedule', scheduleId: 'a', runId: 'r1' } },
      { id: 'p2', turnId: 't1', message },
      { id: 'p3', turnId: 't2', message, origin: { kind: 'review' } },
    ]);
    expect(reopened.pending()[1]).not.toHaveProperty('origin');
  });
});

describe('a transcript from an older version', () => {
  it('rebuilds a version 3 file with the schedule tables and the pending origin', () => {
    const path = file();
    const old = new DatabaseSync(path);
    old.exec(`
      CREATE TABLE pending_inputs (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
        conversation_id TEXT NOT NULL, turn_id TEXT NOT NULL, json TEXT NOT NULL);
      INSERT INTO pending_inputs (id, conversation_id, turn_id, json) VALUES ('old', 'main', 't0', '{}');
      CREATE TABLE schedules (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      INSERT INTO schedules VALUES ('old', '{}');
      PRAGMA user_version = 3;
    `);
    old.close();
    const db = new TranscriptStore(path);
    const main = db.forConversation(MAIN);
    expect(main.pending()).toEqual([]);
    expect(db.load()).toEqual([]);
    main.addPending({ id: 'p', turnId: 't', message: { role: 'user', content: 'hi' }, origin: { kind: 'handback' } });
    expect(main.pending()[0]?.origin).toEqual({ kind: 'handback' });
    db.save(schedule('a'));
    db.addRun(runOf('r', 'a', minute(1)));
    expect(db.openRuns().map(r => r.id)).toEqual(['r']);
    db.close();
    const check = new DatabaseSync(path);
    expect((check.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(5);
    check.close();
  });

  it('rebuilds a version 4 file with the feed table', () => {
    const path = file();
    const old = new DatabaseSync(path);
    old.exec(`
      CREATE TABLE schedules (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, status TEXT NOT NULL, next_at TEXT,
        json TEXT NOT NULL);
      INSERT INTO schedules VALUES ('old', 'main', 'active', NULL, '{}');
      CREATE TABLE feed (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      INSERT INTO feed VALUES ('old', '{}');
      PRAGMA user_version = 4;
    `);
    old.close();
    const db = new TranscriptStore(path);
    expect(db.load()).toEqual([]);
    expect(db.feed(10)).toEqual([]);
    db.addFeed(entry('f1', minute(1)));
    expect(db.pendingIn('topic-1')).toEqual(['f1']);
    db.close();
    const check = new DatabaseSync(path);
    expect((check.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(5);
    check.close();
  });

  it('is emptied and rebuilt with the browser column', () => {
    const path = file();
    const old = new DatabaseSync(path);
    old.exec(`
      CREATE TABLE turns (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, status TEXT NOT NULL,
        started_at TEXT NOT NULL, ended_at TEXT, detail TEXT);
      INSERT INTO turns VALUES ('old', 'main', 'completed', '${at}', NULL, NULL);
      PRAGMA user_version = 2;
    `);
    old.close();
    const db = new TranscriptStore(path);
    const main = db.forConversation(MAIN);
    expect(main.hasTurn('old')).toBe(false);
    main.beginTurn('t1');
    main.markBrowserUsed('t1');
    expect(main.browserTurns()).toEqual(new Set(['t1']));
    db.close();
  });

  it('is copied before it is emptied, a newer one too; a new or current file is not', () => {
    const path = file();
    const first = new TranscriptStore(path);
    expect(first.backup).toBeUndefined();
    first.forConversation(MAIN).beginTurn('kept');
    first.close();
    const current = new TranscriptStore(path);
    expect(current.backup).toBeUndefined();
    current.close();
    const newer = new DatabaseSync(path);
    newer.exec('PRAGMA user_version = 99;');
    newer.close();
    const db = new TranscriptStore(path);
    expect(db.forConversation(MAIN).hasTurn('kept')).toBe(false);
    expect(db.backup).toContain('.v99-');
    db.close();
    const copy = new DatabaseSync(db.backup!);
    expect(copy.prepare('SELECT id FROM turns').all()).toEqual([{ id: 'kept' }]);
    copy.close();
  });
});
