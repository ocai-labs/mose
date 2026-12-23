import { type ChatItem, MAIN, type SearchHit, type Topic } from '@mose/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { setLocale } from '@/lib/i18n.ts';
import { hitTitle, recentConversations, searchGroups } from '@/lib/search.ts';

afterEach(() => setLocale('en'));

const topic = (id: string, title: string, updatedAt: string, extra: Partial<Topic> = {}): Topic => ({
  id,
  title,
  createdAt: updatedAt,
  updatedAt,
  pinned: false,
  archived: false,
  unread: false,
  busy: false,
  waiting: false,
  ...extra,
});

describe('search', () => {
  it('groups hits by kind in a fixed order and drops empty groups', () => {
    const hit = (kind: SearchHit['kind'], key: string): SearchHit => ({
      kind,
      key,
      target: key,
      title: key,
      snippet: '',
    });
    const groups = searchGroups([hit('memory', 'm1'), hit('conversation', 'c1'), hit('memory', 'm2')]);
    expect(groups.map(group => [group.label, group.hits.map(entry => entry.key)])).toEqual([
      ['Chats', ['c1']],
      ['Memory', ['m1', 'm2']],
    ]);
    expect(searchGroups([])).toEqual([]);
    setLocale('zh');
    expect(searchGroups([hit('doc', 'd1')])[0]!.label).toBe('文档');
  });

  it('titles the main chat in the page language and a topic by its title now', () => {
    const hit = (target: string, title: string): SearchHit => ({
      kind: 'conversation',
      key: target,
      target,
      title,
      snippet: '',
    });
    const topics = [topic('t-1', 'Renamed', '2026-10-01T00:00:00Z')];
    expect(hitTitle(hit(MAIN, 'Main chat'), topics)).toBe('Main chat');
    expect(hitTitle(hit('t-1', 'Old title'), topics)).toBe('Renamed');
    expect(hitTitle(hit('t-gone', 'Old title'), topics)).toBe('Old title');
    expect(hitTitle({ ...hit('USER.md', 'USER.md'), kind: 'memory' }, topics)).toBe('USER.md');
    setLocale('zh');
    expect(hitTitle(hit(MAIN, 'Main chat'), topics)).toBe('主聊天');
  });

  it('lists main (its last message) and live topics newest first for the empty search', () => {
    const items: ChatItem[] = [
      { id: 'u', kind: 'user', text: 'Please\n  book a table', at: '2026-10-05T10:00:00Z' },
      { id: 'a', kind: 'agent', text: 'Okay, booked\ntomorrow at seven', done: true },
      { id: 'n', kind: 'notice', text: 'Notice' } as ChatItem,
    ];
    const recent = recentConversations(items, [
      topic('t-old', 'Old topic', '2026-10-01T00:00:00Z'),
      topic('t-new', 'New topic', '2026-10-04T00:00:00Z'),
      topic('t-arch', 'Archived', '2026-10-06T00:00:00Z', { archived: true }),
    ]);
    expect(recent.map(entry => entry.id)).toEqual([MAIN, 't-new', 't-old']);
    expect(recent[0]).toMatchObject({
      title: 'Main chat',
      summary: 'Okay, booked tomorrow at seven',
      at: '2026-10-05T10:00:00Z',
    });
    expect(recent[1]).toMatchObject({ title: 'New topic', at: '2026-10-04T00:00:00Z' });
    expect(recentConversations([], [])).toEqual([{ id: MAIN, title: 'Main chat', summary: '' }]);
  });
});
