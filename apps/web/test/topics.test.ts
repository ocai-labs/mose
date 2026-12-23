import { describe, expect, it } from 'vitest';
import { ago, cleanTitle, listHint, sortTopics } from '@/lib/chat/topics.ts';
import { topicOf } from './helpers.tsx';

const ids = (topics: readonly { id: string }[]) => topics.map(topic => topic.id);

describe('the side chats in the list', () => {
  const topics = [
    topicOf('old', { updatedAt: '2026-12-01T08:00:00Z' }),
    topicOf('new', { updatedAt: '2026-12-03T08:00:00Z' }),
    topicOf('pinned-old', { updatedAt: '2026-11-01T08:00:00Z', pinned: true }),
    topicOf('pinned-new', { updatedAt: '2026-11-02T08:00:00Z', pinned: true }),
    topicOf('archived-old', { updatedAt: '2026-10-01T08:00:00Z', archived: true }),
    topicOf('archived-pinned', { updatedAt: '2026-10-02T08:00:00Z', archived: true, pinned: true }),
    topicOf('archived-new', { updatedAt: '2026-12-05T08:00:00Z', archived: true }),
  ];

  it('put the pinned ones first, then the latest activity first', () => {
    expect(ids(sortTopics(topics).live)).toEqual(['pinned-new', 'pinned-old', 'new', 'old']);
  });

  it('keep the archived ones apart, latest first, their pins ignored', () => {
    expect(ids(sortTopics(topics).archived)).toEqual(['archived-new', 'archived-pinned', 'archived-old']);
  });

  it('leave the list it was given as it was', () => {
    const list = [...topics];
    sortTopics(list);
    expect(list).toEqual(topics);
  });
});

describe('the hover time', () => {
  const now = Date.parse('2026-12-07T12:00:00Z');
  it('says how long ago, in the largest whole unit', () => {
    expect(ago('2026-12-07T11:59:40Z', now)).toBe('Just now');
    expect(ago('2026-12-07T11:55:00Z', now)).toBe('5m');
    expect(ago('2026-12-07T09:00:00Z', now)).toBe('3h');
    expect(ago('2026-12-05T11:00:00Z', now)).toBe('2d');
  });
});

describe('a title from Rename', () => {
  it('is one trimmed line of at most MAX_TITLE', () => {
    expect(cleanTitle('  Trip\n\tplans  ')).toBe('Trip plans');
    expect(cleanTitle('x'.repeat(130))).toHaveLength(120);
    expect(cleanTitle('   ')).toBe('');
  });
});

describe('the hint on the buttons that open the list', () => {
  it('says a topic needs the user before it says one has news', () => {
    expect(listHint([topicOf('a'), topicOf('b')])).toBeUndefined();
    expect(listHint([topicOf('a', { unread: true })])).toBe('unread');
    expect(listHint([topicOf('a', { unread: true }), topicOf('b', { waiting: true })])).toBe('waiting');
  });

  it('ignores archived news but not an archived topic that waits for the user', () => {
    expect(listHint([topicOf('a', { unread: true, archived: true })])).toBeUndefined();
    expect(listHint([topicOf('a', { waiting: true, archived: true })])).toBe('waiting');
  });
});
