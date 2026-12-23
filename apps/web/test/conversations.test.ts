import { MAIN, type ServerMessage } from '@mose/protocol';
import { describe, expect, it } from 'vitest';
import { appReducer, INITIAL_STATE } from '@/lib/connection/app-state.ts';
import { EMPTY_CHAT } from '@/lib/connection/chat-slice.ts';
import {
  chatOf,
  INITIAL_CONVERSATIONS,
  NEW_TOPIC,
  newTopicChat,
  routeChatEvent,
  topicsArrived,
} from '@/lib/connection/conversations.ts';
import { agent, topicOf, turnOf, user } from './helpers.tsx';

const reduce = (...messages: ServerMessage[]) => messages.reduce(appReducer, INITIAL_STATE);
const ids = (items: readonly { id: string }[] | undefined) => items?.map(item => item.id);

describe('chat events, routed by conversation', () => {
  it('go to main without a conversation and to their topic with one', () => {
    const state = reduce(
      { t: 'chat.reset', items: [user('m1', 'Hi')], more: false, turn: turnOf('idle') },
      { t: 'chat.reset', items: [user('t1', 'Topic')], more: true, turn: turnOf('working'), conversation: 'a' },
      { t: 'chat.item', item: agent('m2', 'Hello') },
      { t: 'chat.item', item: agent('t2', 'Wor', { done: false }), conversation: 'a' },
      { t: 'chat.delta', id: 't2', delta: 'king', conversation: 'a' },
      { t: 'chat.turn', ...turnOf('answering', { seq: 2 }), conversation: 'a' },
    );
    expect(ids(state.conversations[MAIN]!.items)).toEqual(['m1', 'm2']);
    expect(state.conversations[MAIN]!.turn?.phase).toBe('idle');
    expect(ids(state.conversations.a!.items)).toEqual(['t1', 't2']);
    expect(state.conversations.a!.items[1]).toMatchObject({ text: 'Working' });
    expect(state.conversations.a).toMatchObject({ more: true, turn: { phase: 'answering' } });
  });

  it('take main by its id too', () => {
    const state = reduce({ t: 'chat.item', item: user('m1', 'Hi'), conversation: MAIN });
    expect(ids(state.conversations[MAIN]!.items)).toEqual(['m1']);
  });

  it('leave the other conversations as they were (the same objects)', () => {
    const before = reduce(
      { t: 'chat.reset', items: [agent('m1', 'Hi', { done: false })], more: false, turn: turnOf('answering') },
      { t: 'chat.reset', items: [], more: false, turn: turnOf('idle'), conversation: 'a' },
    );
    const after = appReducer(before, { t: 'chat.delta', id: 'm1', delta: '!' });
    expect(after.conversations.a).toBe(before.conversations.a);
    expect(after.conversations[MAIN]).not.toBe(before.conversations[MAIN]);
  });

  it('for a topic the page has not loaded wait for its chat.reset', () => {
    const conversations = routeChatEvent(INITIAL_CONVERSATIONS, {
      t: 'chat.item',
      item: user('x', 'Hi'),
      conversation: 'unopened',
    });
    expect(conversations).toBe(INITIAL_CONVERSATIONS);
    expect(reduce({ t: 'chat.turn', ...turnOf('working'), conversation: 'unopened' })).toBe(INITIAL_STATE);
  });
});

describe('the topic list', () => {
  it('drops a deleted topic’s state and leaves it if it was open', () => {
    const held = reduce(
      { t: 'chat.topics', topics: [topicOf('a'), topicOf('b')] },
      { t: 'chat.reset', items: [], more: false, turn: turnOf('idle'), conversation: 'a' },
    );
    const state = topicsArrived({ ...held, current: 'a' }, [topicOf('b')]);
    expect(state.current).toBe(MAIN);
    expect(state.conversations.a).toBeUndefined();
    expect(state.topics.map(topic => topic.id)).toEqual(['b']);
  });

  it('keeps a topic just created that an older list does not have yet', () => {
    const state = topicsArrived({ ...INITIAL_STATE, current: 'new-one' }, [topicOf('b')]);
    expect(state.current).toBe('new-one');
  });
});

describe('the empty topic', () => {
  it('takes a message when main does, and is the same object for the same main turn', () => {
    const turn = turnOf('working');
    expect(newTopicChat(turn)).toBe(newTopicChat(turn));
    expect(newTopicChat(turn).turn).toMatchObject({ phase: 'idle', input: 'send' });
    expect(newTopicChat(turnOf('idle', { input: 'none', blocked: 'noModel' })).turn).toMatchObject({
      input: 'none',
      blocked: 'noModel',
    });
    expect(newTopicChat(undefined).turn).toBeUndefined();
    expect(chatOf({ [MAIN]: { ...EMPTY_CHAT, turn } }, NEW_TOPIC)).toBe(newTopicChat(turn));
    expect(chatOf(INITIAL_CONVERSATIONS, 'unknown')).toBe(EMPTY_CHAT);
  });
});
