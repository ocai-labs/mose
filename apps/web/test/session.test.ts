import { MAIN, MAX_IMAGES, MAX_INPUT } from '@mose/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NEW_TOPIC } from '@/lib/connection/conversations.ts';
import { type PageVisibility, Session } from '@/lib/connection/session.ts';
import { type FakeSocket, fakeTransport, settle, topicOf, turnOf, user } from './helpers.tsx';

afterEach(() => vi.useRealTimers());

async function openSession(visibility?: PageVisibility) {
  const { transport, sockets } = fakeTransport({ retryMs: 5 });
  const session = new Session(transport, visibility);
  session.start();
  await settle();
  const socket = sockets[0]!;
  socket.open();
  return { session, socket, sockets };
}

const image = { data: 'data:image/jpeg;base64,AAAA', name: 'a.jpg' };
/** What the page sent after hello, without the requestIds (they are checked where they matter). */
const sentAfterHello = (socket: FakeSocket) =>
  socket.sent.slice(1).map(message => {
    const { requestId: _requestId, ...rest } = message as { requestId?: string };
    return rest;
  });
const sentOf = (socket: FakeSocket, t: string) =>
  socket.sent.filter(message => (message as { t: string }).t === t) as Record<string, unknown>[];

describe('the session', () => {
  it('reduces what the host says into one state', async () => {
    const { session, socket } = await openSession();
    socket.receive({ t: 'welcome', protocol: 1, agentName: 'Jason' });
    socket.receive({ t: 'chat.reset', items: [user('u1', 'Hi')], more: false, turn: turnOf('idle') });
    socket.receive({ t: 'chat.model', model: 'deepseek/flash' });
    socket.receive({ t: 'browser.holder', holder: 'user' });
    socket.receive({ t: 'chat.topics', topics: [topicOf('t1')] });
    socket.receive({ t: 'chat.context', context: { used: 10, window: 100, percent: 10 } });
    const state = session.store.get();
    expect(state).toMatchObject({
      link: 'open',
      agentName: 'Jason',
      holder: 'user',
      model: { model: 'deepseek/flash' },
      current: MAIN,
    });
    expect(state.conversations[MAIN]!.items).toHaveLength(1);
    expect(state.conversations[MAIN]!.context).toEqual({ used: 10, window: 100, percent: 10 });
    expect(state.topics.map(topic => topic.id)).toEqual(['t1']);
  });

  it('keeps each conversation’s context use apart', async () => {
    const { session, socket } = await openSession();
    const use = (used: number) => ({ used, window: 1000, percent: used / 10 });
    socket.receive({ t: 'chat.reset', items: [], more: false, turn: turnOf('idle'), context: use(100) });
    socket.receive({ t: 'chat.reset', items: [], more: false, turn: turnOf('idle'), conversation: 't1' });
    expect(session.store.get().conversations.t1!.context).toBeUndefined();
    socket.receive({ t: 'chat.context', conversation: 't1', context: use(300) });
    // A topic the page has not loaded: its reset will carry it.
    socket.receive({ t: 'chat.context', conversation: 't2', context: use(500) });
    const { conversations } = session.store.get();
    expect(conversations[MAIN]!.context).toEqual(use(100));
    expect(conversations.t1!.context).toEqual(use(300));
    expect(conversations.t2).toBeUndefined();
  });

  it('forgets every turn and the browser holder when the link drops', async () => {
    const { session, socket } = await openSession();
    socket.receive({ t: 'chat.reset', items: [], more: false, turn: turnOf('working') });
    socket.receive({ t: 'chat.reset', items: [], more: false, turn: turnOf('working'), conversation: 't1' });
    socket.receive({ t: 'browser.holder', holder: 'agent' });
    socket.drop();
    const state = session.store.get();
    expect(state.link).toBe('connecting');
    expect(state.conversations[MAIN]!.turn).toBeUndefined();
    expect(state.conversations.t1!.turn).toBeUndefined();
    expect(state.holder).toBe('none');
  });

  it('sends a message, with images and Stop and send, to main or a topic', async () => {
    const { session, socket } = await openSession();
    expect(session.send(MAIN, 'Book a table')).toBe(true);
    expect(session.send(MAIN, '', [image], true)).toBe(true);
    expect(session.send('t1', 'In the topic')).toBe(true);
    expect(sentAfterHello(socket)).toEqual([
      { t: 'chat.send', text: 'Book a table' },
      { t: 'chat.send', text: '', images: [image], stop: true },
      { t: 'chat.send', text: 'In the topic', conversation: 't1' },
    ]);
    const ids = sentOf(socket, 'chat.send').map(message => message.requestId);
    expect(new Set(ids).size).toBe(3);
  });

  it('refuses an empty, too long or too heavy message, and says so when offline', async () => {
    const { session, socket } = await openSession();
    expect(session.send(MAIN, '  ')).toBe(false);
    expect(session.send(MAIN, 'x'.repeat(MAX_INPUT + 1))).toBe(false);
    expect(session.send(MAIN, 'x', Array(MAX_IMAGES + 1).fill(image))).toBe(false);
    expect(socket.sent).toHaveLength(1);
    expect(session.store.get().failure).toBeNull();
    socket.drop();
    expect(session.send(MAIN, 'Hi')).toBe(false);
    expect(session.store.get().failure?.text).toBe('Message not sent');
  });

  it('takes over and hands back the browser, and stops the open conversation’s turn', async () => {
    const { session, socket } = await openSession();
    session.takeover();
    session.release();
    session.interrupt(MAIN);
    session.interrupt('t1');
    expect(socket.sent.slice(1)).toEqual([
      { t: 'browser.takeover' },
      { t: 'browser.release' },
      { t: 'chat.interrupt' },
      { t: 'chat.interrupt', conversation: 't1' },
    ]);
  });

  it('pages older history in, one request at a time, per conversation', async () => {
    const { session, socket } = await openSession();
    socket.receive({ t: 'chat.reset', items: [user('u5', 'e')], more: true, turn: turnOf('idle'), conversation: 't1' });
    const loading = session.loadOlder('t1');
    void session.loadOlder('t1');
    expect(session.store.get().conversations.t1!.loadingOlder).toBe(true);
    const requests = sentOf(socket, 'conversation.older');
    expect(requests).toEqual([
      { t: 'conversation.older', before: 'u5', conversation: 't1', requestId: expect.any(String) },
    ]);
    socket.receive({
      t: 'chat.older',
      requestId: requests[0]!.requestId as string,
      items: [user('u4', 'd')],
      more: false,
      conversation: 't1',
    });
    await loading;
    const chat = session.store.get().conversations.t1!;
    expect(chat.items.map(item => item.id)).toEqual(['u4', 'u5']);
    expect(chat).toMatchObject({ more: false, loadingOlder: false });
    expect(session.store.get().conversations[MAIN]!.items).toEqual([]);
  });
});

describe('a refused message', () => {
  it('goes back to the composer of the conversation its requestId names', async () => {
    vi.useFakeTimers();
    const { transport, sockets } = fakeTransport();
    const session = new Session(transport);
    session.start();
    await vi.advanceTimersByTimeAsync(0);
    const socket = sockets[0]!;
    socket.open();
    const main: string[] = [];
    const topic: string[] = [];
    session.onUnsent(MAIN, text => main.push(text));
    session.onUnsent('t1', text => topic.push(text));
    session.send(MAIN, 'For main');
    session.send('t1', 'For the topic');
    const [toMain, toTopic] = sentOf(socket, 'chat.send').map(message => message.requestId as string);
    socket.receive({ t: 'error', code: 'chat', message: 'The topic is busy', requestId: toTopic! });
    expect(topic).toEqual(['For the topic']);
    expect(main).toEqual([]);
    expect(session.store.get().failure?.text).toBe('The topic is busy');
    // No requestId, or one the page did not send: only the toast, nothing guessed back.
    socket.receive({ t: 'error', code: 'chat', message: 'Something else' });
    socket.receive({ t: 'error', code: 'chat', message: 'Other', requestId: 'unknown' });
    expect(main).toEqual([]);
    // Once the host shows main's message, its id no longer brings it back.
    socket.receive({ t: 'chat.item', item: user('u1', 'For main') });
    socket.receive({ t: 'error', code: 'chat', message: 'Late', requestId: toMain! });
    expect(main).toEqual([]);
    // The toast goes after a while.
    await vi.advanceTimersByTimeAsync(4000);
    expect(session.store.get().failure).toBeNull();
  });

  it('waits in the draft when its composer is not shown', async () => {
    const { session, socket } = await openSession();
    session.setDraft('t1', 'typed later');
    session.send('t1', 'Refused');
    const [sent] = sentOf(socket, 'chat.send');
    socket.receive({ t: 'error', code: 'input', message: 'Too long', requestId: sent!.requestId as string });
    expect(session.draft('t1')).toBe('Refused\n\ntyped later');
  });
});

describe('opening a topic', () => {
  it('loads it once per socket and clears its unread mark while it is open', async () => {
    const { session, socket } = await openSession();
    socket.receive({ t: 'chat.topics', topics: [topicOf('t1', { unread: true }), topicOf('t2')] });
    session.open('t1');
    session.open(MAIN);
    session.open('t1');
    expect(session.store.get().current).toBe('t1');
    expect(sentOf(socket, 'conversation.load')).toEqual([
      { t: 'conversation.load', conversation: 't1', requestId: expect.any(String) },
    ]);
    expect(sentOf(socket, 'topic.markRead')).toHaveLength(2);
    socket.receive({
      t: 'chat.reset',
      items: [user('u1', 'Hi')],
      more: false,
      turn: turnOf('idle'),
      conversation: 't1',
    });
    // The host has cleared it.
    socket.receive({ t: 'chat.topics', topics: [topicOf('t1'), topicOf('t2')] });
    session.open('t2');
    session.open('t1');
    expect(sentOf(socket, 'conversation.load').map(message => message.conversation)).toEqual(['t1', 't2']);
    expect(sentOf(socket, 'topic.markRead')).toHaveLength(2);
    // Something new arrives while it is open: the list marks it unread, the page clears it.
    socket.receive({ t: 'chat.topics', topics: [topicOf('t1', { unread: true }), topicOf('t2')] });
    expect(sentOf(socket, 'topic.markRead')).toHaveLength(3);
    // Not while another conversation is open.
    session.open(MAIN);
    socket.receive({ t: 'chat.topics', topics: [topicOf('t1', { unread: true }), topicOf('t2')] });
    expect(sentOf(socket, 'topic.markRead')).toHaveLength(3);
  });

  it('asks again for the open topic after a reconnect, once the topic list says it is still there', async () => {
    const { session, socket, sockets } = await openSession();
    socket.receive({ t: 'chat.topics', topics: [topicOf('t1')] });
    session.open('t1');
    socket.receive({ t: 'chat.reset', items: [], more: false, turn: turnOf('idle'), conversation: 't1' });
    socket.drop();
    await new Promise(resolve => setTimeout(resolve, 20));
    const again = sockets[1]!;
    again.open();
    again.receive({ t: 'welcome', protocol: 1, agentName: 'Mose' });
    again.receive({ t: 'chat.reset', items: [], more: false, turn: turnOf('idle') });
    expect(sentOf(again, 'conversation.load')).toEqual([]);
    again.receive({ t: 'chat.topics', topics: [topicOf('t1')] });
    expect(sentOf(again, 'conversation.load')).toEqual([
      { t: 'conversation.load', conversation: 't1', requestId: expect.any(String) },
    ]);
    expect(session.store.get().current).toBe('t1');
  });

  it('goes to main after a reconnect when the open topic was deleted meanwhile, without asking for it', async () => {
    const { session, socket, sockets } = await openSession();
    socket.receive({ t: 'chat.topics', topics: [topicOf('t1'), topicOf('t2')] });
    session.open('t1');
    socket.drop();
    await new Promise(resolve => setTimeout(resolve, 20));
    const again = sockets[1]!;
    again.open();
    again.receive({ t: 'welcome', protocol: 1, agentName: 'Mose' });
    again.receive({ t: 'chat.topics', topics: [topicOf('t2')] });
    expect(session.store.get().current).toBe(MAIN);
    expect(sentOf(again, 'conversation.load')).toEqual([]);
    expect(session.store.get().failure).toBeNull();
  });

  it('shows a failed load and asks again when the topic is opened again', async () => {
    const { session, socket } = await openSession();
    socket.receive({ t: 'chat.topics', topics: [topicOf('t1')] });
    session.open('t1');
    const [load] = sentOf(socket, 'conversation.load');
    socket.receive({
      t: 'error',
      code: 'internal',
      message: 'That did not work.',
      requestId: load!.requestId as string,
    });
    expect(session.store.get().failedLoads).toEqual({ t1: 'That did not work.' });
    expect(session.store.get().failure?.text).toBe('That did not work.');
    session.open('t1');
    const loads = sentOf(socket, 'conversation.load');
    expect(loads).toHaveLength(2);
    expect(session.store.get().failedLoads).toEqual({});
    // The answer echoes the second load's id.
    socket.receive({
      t: 'chat.reset',
      items: [],
      more: false,
      turn: turnOf('idle'),
      conversation: 't1',
      requestId: loads[1]!.requestId as string,
    });
    expect(session.store.get().conversations.t1!.loaded).toBe(true);
    session.open('t1');
    expect(sentOf(socket, 'conversation.load')).toHaveLength(2);
  });

  it('clears the unread mark only while the page is in front', async () => {
    let visible = false;
    let onVisible = () => {};
    const { session, socket } = await openSession({
      visible: () => visible,
      onVisible: listener => {
        onVisible = listener;
      },
    });
    socket.receive({ t: 'chat.topics', topics: [topicOf('t1')] });
    session.open('t1');
    socket.receive({ t: 'chat.topics', topics: [topicOf('t1', { unread: true })] });
    expect(sentOf(socket, 'topic.markRead')).toEqual([]);
    visible = true;
    onVisible();
    expect(sentOf(socket, 'topic.markRead')).toEqual([{ t: 'topic.markRead', conversation: 't1' }]);
  });

  it('goes back to main when the open topic is deleted', async () => {
    const { session, socket } = await openSession();
    socket.receive({ t: 'chat.topics', topics: [topicOf('t1')] });
    session.open('t1');
    socket.receive({ t: 'chat.reset', items: [], more: false, turn: turnOf('idle'), conversation: 't1' });
    expect(session.deleteTopic('t1')).toBe(true);
    expect(sentOf(socket, 'topic.delete')).toEqual([
      { t: 'topic.delete', conversation: 't1', requestId: expect.any(String) },
    ]);
    socket.receive({ t: 'chat.topics', topics: [] });
    expect(session.store.get().current).toBe(MAIN);
    expect(session.store.get().conversations.t1).toBeUndefined();
  });

  it('renames with a clean title, pins and archives', async () => {
    const { session, socket } = await openSession();
    expect(session.updateTopic('t1', { title: `  Trip\n plans ${'x'.repeat(200)}` })).toBe(true);
    expect(session.updateTopic('t1', { title: '   ' })).toBe(false);
    session.updateTopic('t1', { pinned: true });
    session.updateTopic('t1', { archived: true });
    const updates = sentOf(socket, 'topic.update');
    expect(updates.map(({ requestId: _requestId, ...rest }) => rest)).toEqual([
      { t: 'topic.update', conversation: 't1', title: `Trip plans ${'x'.repeat(109)}` },
      { t: 'topic.update', conversation: 't1', pinned: true },
      { t: 'topic.update', conversation: 't1', archived: true },
    ]);
  });
});

describe('a new topic', () => {
  it('is created by its first message, and the page switches to it', async () => {
    const { session, socket } = await openSession();
    socket.receive({ t: 'chat.reset', items: [], more: false, turn: turnOf('idle') });
    session.open(NEW_TOPIC);
    expect(sentOf(socket, 'conversation.load')).toEqual([]);
    expect(session.send(NEW_TOPIC, 'Plan a trip', [image])).toBe(true);
    expect(session.store.get().creatingTopic).toBe(true);
    // One at a time.
    expect(session.send(NEW_TOPIC, 'Again')).toBe(false);
    const [create] = sentOf(socket, 'topic.create');
    expect(create).toEqual({ t: 'topic.create', text: 'Plan a trip', images: [image], requestId: expect.any(String) });
    expect(sentOf(socket, 'chat.send')).toEqual([]);
    socket.receive({ t: 'chat.topics', topics: [topicOf('t9')] });
    socket.receive({ t: 'topic.created', requestId: create!.requestId as string, conversation: 't9' });
    await settle();
    socket.receive({
      t: 'chat.reset',
      items: [user('u1', 'Plan a trip')],
      more: false,
      turn: turnOf('thinking'),
      conversation: 't9',
    });
    const state = session.store.get();
    expect(state.current).toBe('t9');
    expect(state.creatingTopic).toBe(false);
    expect(state.conversations.t9!.items.map(item => item.id)).toEqual(['u1']);
    // Its history came with topic.created: no load asked for.
    expect(sentOf(socket, 'conversation.load')).toEqual([]);
  });

  it('stays where the user went meanwhile', async () => {
    const { session, socket } = await openSession();
    session.open(NEW_TOPIC);
    session.send(NEW_TOPIC, 'Plan a trip');
    session.open(MAIN);
    const [create] = sentOf(socket, 'topic.create');
    socket.receive({ t: 'topic.created', requestId: create!.requestId as string, conversation: 't9' });
    await settle();
    expect(session.store.get().current).toBe(MAIN);
  });

  it('puts the text and images back in the empty topic when the host refuses it', async () => {
    const { session, socket } = await openSession();
    session.open(NEW_TOPIC);
    const unsent: unknown[] = [];
    session.onUnsent(NEW_TOPIC, (text, images) => unsent.push({ text, images }));
    session.send(NEW_TOPIC, 'Plan a trip', [{ ...image, thumb: 'data:thumb' }]);
    const [create] = sentOf(socket, 'topic.create');
    // The tile's picture stays on the page.
    expect(create!.images).toEqual([image]);
    socket.receive({ t: 'error', code: 'input', message: 'Too long', requestId: create!.requestId as string });
    await settle();
    expect(unsent).toEqual([{ text: 'Plan a trip', images: [{ ...image, thumb: 'data:thumb' }] }]);
    expect(session.store.get()).toMatchObject({
      current: NEW_TOPIC,
      creatingTopic: false,
      failure: { text: 'Too long' },
    });
  });

  it('keeps the text and images for the empty topic when its composer is not shown', async () => {
    const { session, socket } = await openSession();
    session.open(NEW_TOPIC);
    session.send(NEW_TOPIC, 'Plan a trip', [image]);
    session.open(MAIN);
    socket.drop();
    await settle();
    expect(session.draft(NEW_TOPIC)).toBe('Plan a trip');
    expect(session.draftImages(NEW_TOPIC)).toEqual([{ ...image, thumb: image.data }]);
  });
});
