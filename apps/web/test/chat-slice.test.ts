import type { ServerMessage } from '@mose/protocol';
import { describe, expect, it } from 'vitest';
import {
  type ChatState,
  chatDisconnected,
  chatReducer,
  EMPTY_CHAT,
  MAX_ITEMS,
  newerTurn,
  olderArrived,
} from '@/lib/connection/chat-slice.ts';
import { agent, turnOf, user } from './helpers.tsx';

const reduce = (chat: ChatState, ...messages: ServerMessage[]) => messages.reduce(chatReducer, chat);
const ids = (chat: ChatState) => chat.items.map(item => item.id);

describe('the conversation as the page holds it', () => {
  it('starts from chat.reset: its items, more and turn', () => {
    const chat = reduce(EMPTY_CHAT, { t: 'chat.reset', items: [user('u1', 'Hi')], more: true, turn: turnOf('idle') });
    expect(ids(chat)).toEqual(['u1']);
    expect(chat.more).toBe(true);
    expect(chat.loaded).toBe(true);
    expect(chat.turn?.phase).toBe('idle');
  });

  it('keeps the older pages the reader scrolled in above a reset', () => {
    const held = { ...EMPTY_CHAT, items: [user('o1', 'a'), user('o2', 'b'), user('n1', 'c')], more: true };
    const chat = reduce(held, {
      t: 'chat.reset',
      items: [user('n1', 'c'), agent('n2', 'd')],
      more: true,
      turn: turnOf('idle'),
    });
    expect(ids(chat)).toEqual(['o1', 'o2', 'n1', 'n2']);
    // A reset that does not overlap what is held replaces it.
    const fresh = reduce(held, { t: 'chat.reset', items: [user('x', 'e')], more: false, turn: turnOf('idle') });
    expect(ids(fresh)).toEqual(['x']);
    expect(fresh.more).toBe(false);
  });

  it('adds an item, or replaces the one with its id', () => {
    const chat = reduce(
      EMPTY_CHAT,
      { t: 'chat.item', item: user('u1', 'Hi') },
      { t: 'chat.item', item: agent('a1', '', { done: false }) },
      { t: 'chat.item', item: agent('a1', 'Hello', { done: true }) },
    );
    expect(ids(chat)).toEqual(['u1', 'a1']);
    expect(chat.items[1]).toMatchObject({ text: 'Hello', done: true });
  });

  it('appends a delta to its agent message, and ignores one for anything else', () => {
    const start = reduce(EMPTY_CHAT, { t: 'chat.item', item: agent('a1', 'Hel', { done: false }) });
    const chat = reduce(start, { t: 'chat.delta', id: 'a1', delta: 'lo' }, { t: 'chat.delta', id: 'gone', delta: 'x' });
    expect(chat.items[0]).toMatchObject({ text: 'Hello' });
    const withUser = reduce(EMPTY_CHAT, { t: 'chat.item', item: user('u1', 'Hi') });
    expect(reduce(withUser, { t: 'chat.delta', id: 'u1', delta: '!' })).toBe(withUser);
  });

  it('replaces the turn whole and drops a stale one', () => {
    const working = turnOf('working', { seq: 5, activity: { key: 'browsing', text: 'Opening the page' } } as never);
    const chat = reduce(EMPTY_CHAT, { t: 'chat.turn', ...working });
    expect(chat.turn).toEqual(working);
    // Whole: a newer snapshot without activity has none.
    const answering = reduce(chat, { t: 'chat.turn', ...turnOf('answering', { seq: 6 }) });
    expect(answering.turn).toEqual(turnOf('answering', { seq: 6 }));
    // Stale: a lower seq changes nothing.
    expect(reduce(answering, { t: 'chat.turn', ...turnOf('thinking', { seq: 4 }) })).toBe(answering);
    expect(newerTurn(turnOf('idle', { seq: 3 }), turnOf('working', { seq: 3 })).phase).toBe('working');
  });

  it('holds at most MAX_ITEMS, and then has more', () => {
    const items = Array.from({ length: MAX_ITEMS }, (_, index) => user(`u${index}`, 'x'));
    const chat = reduce({ ...EMPTY_CHAT, items }, { t: 'chat.item', item: user('new', 'y') });
    expect(chat.items).toHaveLength(MAX_ITEMS);
    expect(chat.items[0]!.id).toBe('u1');
    expect(chat.more).toBe(true);
  });

  it('forgets the turn when the socket closes, keeping the items', () => {
    const chat = reduce(EMPTY_CHAT, {
      t: 'chat.reset',
      items: [user('u1', 'Hi')],
      more: false,
      turn: turnOf('working'),
    });
    const offline = chatDisconnected(chat);
    expect(offline.turn).toBeUndefined();
    expect(offline.loaded).toBe(false);
    expect(ids(offline)).toEqual(['u1']);
  });
});

describe('an older page', () => {
  const held: ChatState = { ...EMPTY_CHAT, items: [user('u5', 'e'), user('u6', 'f')], more: true, loadingOlder: true };

  it('goes above the oldest item, without repeats', () => {
    const chat = olderArrived(held, 'u5', {
      t: 'chat.older',
      requestId: 'r1',
      items: [user('u3', 'c'), user('u4', 'd'), user('u5', 'e')],
      more: false,
    });
    expect(ids(chat)).toEqual(['u3', 'u4', 'u5', 'u6']);
    expect(chat.more).toBe(false);
    expect(chat.loadingOlder).toBe(false);
  });

  it('is dropped when the oldest item moved meanwhile, or it failed', () => {
    const page = { t: 'chat.older' as const, requestId: 'r1', items: [user('u1', 'a')], more: false };
    const moved = olderArrived(held, 'u0', page);
    expect(ids(moved)).toEqual(['u5', 'u6']);
    expect(moved.more).toBe(true);
    expect(olderArrived(held, 'u5', undefined)).toMatchObject({ more: true, loadingOlder: false });
  });
});
