import { describe, expect, it } from 'vitest';
import {
  type ActivityDetail,
  ActivityDetailSchema,
  type ActivityEntry,
  ActivityEntrySchema,
  ClientMessageSchema,
  FEED_KINDS,
  parseServerMessage,
  type ServerMessage,
  topicHref,
  topicOfHref,
} from '../src/index.ts';

const entry: ActivityEntry = {
  id: 'f1',
  conversation: 'topic-1',
  kind: 'run',
  title: 'Daily interview questions',
  summary: 'Three new questions; notes for LC 480.',
  at: '2026-12-07T08:10:00.000Z',
  status: 'done',
  turnId: 't1',
  scheduleId: 's1',
  kept: true,
  review: 'pending',
};

const roundTrip = (message: ServerMessage) =>
  expect(parseServerMessage(JSON.parse(JSON.stringify(message)))).toEqual({ ok: true, message });

describe('feed messages', () => {
  it('round-trips activity with the review state', () => {
    const review: ActivityEntry = {
      id: 'f2',
      conversation: 'main',
      kind: 'review',
      title: 'Review',
      summary: 'Read 2, nothing to say',
      at: '2026-12-07T08:11:00.000Z',
      status: 'quiet',
      kept: false,
      count: 2,
    };
    roundTrip({
      t: 'activity',
      entries: [review, entry],
      review: { nextAt: '2026-12-08T07:00:00.000Z', lastAt: '2026-12-07T08:11:00.000Z', quiet: false, pending: 0 },
    });
    roundTrip({ t: 'activity', entries: [], review: { quiet: true, pending: 3 } });
  });

  it("round-trips a turn's note title and summary on its row, never its detail", () => {
    const noted: ActivityEntry = {
      ...entry,
      kind: 'turn',
      note: { title: 'Find two interview questions', summary: 'Found LC 480 and LC 146.' },
    };
    roundTrip({ t: 'activity', entries: [noted], review: { quiet: false, pending: 1 } });
    expect(ActivityEntrySchema.parse({ ...noted, request: 'x', steps: [], reply: 'y' })).toEqual(noted);
    expect(ActivityEntrySchema.safeParse({ ...entry, note: { title: 'x' } }).success).toBe(false);
  });

  it("asks for one entry's detail and round-trips it: the request, its steps, the reply and the note's lines", () => {
    expect(ClientMessageSchema.safeParse({ t: 'activity.get', requestId: 'r1', id: 'turn:t1' }).success).toBe(true);
    expect(ClientMessageSchema.safeParse({ t: 'activity.get', id: 'turn:t1' }).success).toBe(false);
    expect(FEED_KINDS).toEqual(['activity.get']);
    const detail: ActivityDetail = {
      request: 'Find two interview questions',
      steps: [
        { id: 's1', tool: 'browser_navigate', done: true, success: true, presentation: { url: 'https://a.test/' } },
        { id: 's2', tool: 'memory_search', done: false },
      ],
      reply: '**LC 480** and LC 146.',
      lines: [{ ids: ['s1'], text: 'Opened the problem list', ok: true }],
    };
    roundTrip({ t: 'activity.detail', requestId: 'r1', id: 'turn:t1', detail });
    roundTrip({ t: 'activity.detail', requestId: 'r2', id: 'run:r1', detail: {} });
    const bad = (change: Record<string, unknown>) => !ActivityDetailSchema.safeParse({ ...detail, ...change }).success;
    expect(bad({ steps: [{ id: 's1', tool: 'x' }] })).toBe(true);
    expect(bad({ lines: [{ ids: 's1', text: 'z', ok: true }] })).toBe(true);
    expect(bad({ lines: [{ ids: ['s1'], text: 'z' }] })).toBe(true);
  });

  it('round-trips takeovers, identity and agent.notify', () => {
    roundTrip({
      t: 'takeovers',
      takeovers: [
        { tookOverAt: '2026-12-07T09:00:00.000Z' },
        { tookOverAt: '2026-12-06T09:00:00.000Z', returnedAt: '2026-12-06T09:02:00.000Z', conversation: 'topic-1' },
      ],
    });
    roundTrip({ t: 'identity', name: 'Mose', inboxCount: 0 });
    roundTrip({
      t: 'identity',
      name: 'Mose',
      bornAt: '2026-12-01T08:00:00.000Z',
      memoryUpdatedAt: '2026-12-07T09:30:00.000Z',
      consolidation: {
        at: '2026-12-07T04:10:00.000Z',
        report: { changed: [{ path: 'USER.md', note: 'Added the dentist.' }], kept: 1, rejected: 0 },
      },
      inboxCount: 1,
    });
    roundTrip({ t: 'identity', name: 'Mose', consolidation: { at: '2026-12-07T04:10:00.000Z' }, inboxCount: 0 });
    roundTrip({
      t: 'agent.notify',
      kind: 'review',
      title: 'Mose',
      text: 'The LC 480 notes are in the interview topic.',
      at: '2026-12-07T08:11:00.000Z',
      conversation: 'main',
    });
  });

  it('rejects wrong shapes', () => {
    expect(ActivityEntrySchema.safeParse({ ...entry, status: 'skipped' }).success).toBe(false);
    expect(ActivityEntrySchema.safeParse({ ...entry, review: 'later' }).success).toBe(false);
    expect(ActivityEntrySchema.safeParse({ ...entry, review: undefined }).success).toBe(false);
    const { kept: _kept, ...noKept } = entry;
    expect(ActivityEntrySchema.safeParse(noKept).success).toBe(false);
    expect(parseServerMessage({ t: 'activity', entries: [entry] }).ok).toBe(false);
    expect(parseServerMessage({ t: 'identity' }).ok).toBe(false);
    expect(
      parseServerMessage({ t: 'agent.notify', kind: 'run', title: 'a', text: 'b', at: 'c', conversation: 'main' }).ok,
    ).toBe(false);
  });
});

describe('topic links', () => {
  it('round-trips any id', () => {
    for (const id of ['topic-1', '6f1c2c1e-1b2a-4c3d-9e8f-0a1b2c3d4e5f', 'a/b c#d?%', '话题'])
      expect(topicOfHref(topicHref(id))).toBe(id);
    expect(topicHref('a/b')).toBe('#topic/a%2Fb');
  });

  it('is undefined for other hrefs', () => {
    for (const href of ['', '#topic/', '#topics/x', 'https://a.com/#topic/x', '/topic/x', '#topic/%E0%A4%A'])
      expect(topicOfHref(href)).toBeUndefined();
  });
});
