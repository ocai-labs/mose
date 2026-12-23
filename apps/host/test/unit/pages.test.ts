// The pages' socket over a fake connection: one handler per message kind (Handlers is a mapped type, so a kind
// without one does not compile; this test also sends every kind), topics created, renamed, opened and deleted over
// the wire, and every refusal echoing the request's requestId. A topic is announced only once its first message is
// in; a page that opens a conversation mid-answer gets the text so far, and the deltas after it continue it. A page's
// chat messages apply in the order they came, and a page that cannot keep up is dropped.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type ChatItem,
  type ClientMessage,
  type ClientMessageKind,
  FEED_KINDS,
  GOALS_KINDS,
  IDEAS_KINDS,
  LIBRARY_KINDS,
  MAIN,
  REQUESTS_KINDS,
  SEARCH_KINDS,
  SERVICES_KINDS,
  SETTINGS_KINDS,
  type ServerMessage,
  SYSTEM_FILES_KINDS,
} from '@mose/protocol';
import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import { InputError } from '../../src/chat/conversation.ts';
import { searchHits } from '../../src/memory/search-hits.ts';
import { SystemFiles } from '../../src/memory/system-files.ts';
import { type Handlers, MAX_BUFFERED, MAX_REPLY, Pages, type PagesDeps } from '../../src/server/pages.ts';
import type { WebSocketConnection } from '../../src/server/websocket.ts';
import { RemoteAccessRefusal } from '../../src/tailscale/remote-access.ts';
import { MAX_ASSET_BYTES } from '../../src/work/assets.ts';
import { Workspace } from '../../src/work/workspace.ts';
import { conversationsHarness } from './helpers/harness.ts';
import { memoryFixture } from './helpers/memory-fixture.ts';
import { MemoryWorkFiles } from './helpers/memory-work-files.ts';
import { deferred, type ScriptStep, until } from './helpers/scripted-model.ts';
import { SERVICES_SAMPLES } from './helpers/services-samples.ts';

function socket() {
  const received: ServerMessage[] = [];
  const ws = {
    bufferedBytes: 0,
    closed: undefined as number | undefined,
    onText: (_text: string) => {},
    onBinary: () => {},
    onClose: () => {},
    send: (text: string) => received.push(JSON.parse(text)),
    close(code: number) {
      this.closed = code;
    },
  };
  return { ws, received };
}

function setup(
  script: ScriptStep[] = Array.from({ length: 20 }, () => ({ text: 'Sure.' })),
  options: Parameters<typeof conversationsHarness>[1] = {},
  pageDeps: Partial<PagesDeps> = {},
) {
  // Broadcasts reach the page as the host's would.
  let pages: Pages | undefined;
  const h = conversationsHarness(script, { ...options, onBroadcast: message => pages?.broadcast(message) });
  const actions: string[] = [];
  pages = new Pages({
    conversations: h.conversations,
    agentName: () => 'Mose',
    model: () => ({}),
    holder: () => 'agent',
    takeover: () => actions.push('takeover'),
    handBack: () => actions.push('handBack'),
    answerDialog: accept => actions.push(`dialog:${accept}`),
    sessionActive: () => true,
    linkPreview: async ({ requestId }) => ({
      t: 'link.result',
      requestId,
      error: { code: 'unavailable', message: 'x' },
    }),
    log: () => {},
    ...pageDeps,
  });
  const { ws, received } = socket();
  pages.attach(ws as unknown as WebSocketConnection, 'session');
  h.sent.length = 0;
  const conversations = h.conversations;
  const send = (message: ClientMessage | Record<string, unknown>) => ws.onText(JSON.stringify(message));
  const of = <T extends ServerMessage['t']>(t: T) =>
    received.filter((m): m is Extract<ServerMessage, { t: T }> => m.t === t);
  return { h, pages, ws, received, send, of, actions, conversations };
}

/** A sample of every client message kind; Record<ClientMessageKind, …> keeps it complete. */
const SAMPLES: Record<ClientMessageKind, ClientMessage> = {
  hello: { t: 'hello', protocol: 1 },
  'chat.send': { t: 'chat.send', text: 'hi', requestId: 's1' },
  'chat.interrupt': { t: 'chat.interrupt' },
  'conversation.load': { t: 'conversation.load', requestId: 'g1', conversation: 'main' },
  'conversation.older': { t: 'conversation.older', requestId: 'o1', before: 'nothing' },
  'topic.create': { t: 'topic.create', requestId: 'c1', text: 'A new topic' },
  ...SERVICES_SAMPLES,
  'topic.update': { t: 'topic.update', requestId: 'u1', conversation: 'nope', pinned: true },
  'topic.delete': { t: 'topic.delete', requestId: 'd1', conversation: 'nope' },
  'topic.markRead': { t: 'topic.markRead', conversation: 'nope' },
  'browser.takeover': { t: 'browser.takeover' },
  'browser.release': { t: 'browser.release' },
  'browser.dialog': { t: 'browser.dialog', accept: false },
  'link.preview': { t: 'link.preview', requestId: 'l1', url: 'https://example.com/' },
  'schedule.action': { t: 'schedule.action', requestId: 'a1', scheduleId: 'nope', action: 'pause' },
  'heartbeat.action': { t: 'heartbeat.action', requestId: 'hb1', action: 'runNow' },
  'doc.list': { t: 'doc.list', requestId: 'x-doc.list' },
  'doc.get': { t: 'doc.get', requestId: 'x-doc.get', docId: 'documents/a.md' },
  'uploads.list': { t: 'uploads.list', requestId: 'x-uploads.list' },
  'uploads.add': { t: 'uploads.add', requestId: 'x-uploads.add', files: [{ name: 'a.txt', data: 'YQ==' }] },
  'uploads.rename': { t: 'uploads.rename', requestId: 'x-uploads.rename', path: 'uploads/a.txt', name: 'b.txt' },
  'uploads.delete': { t: 'uploads.delete', requestId: 'x-uploads.delete', path: 'uploads/a.txt' },
  'asset.get': { t: 'asset.get', requestId: 'x-asset.get', path: 'a.png' },
  'asset.save': { t: 'asset.save', requestId: 'x-asset.save', path: 'a.xlsx', data: 'AA', version: 'v1' },
  'office.preview': { t: 'office.preview', requestId: 'x-office.preview', path: 'a.docx' },
  'files.list': { t: 'files.list', requestId: 'x-files.list' },
  'files.read': { t: 'files.read', requestId: 'x-files.read', path: 'SOUL.md' },
  'files.write': { t: 'files.write', requestId: 'x-files.write', path: 'SOUL.md', content: '#', version: 'v1' },
  'files.restore': { t: 'files.restore', requestId: 'x-files.restore', path: 'SOUL.md', hash: 'abc', version: 'v1' },
  'search.query': { t: 'search.query', requestId: 'x-search.query', query: 'ada' },
  'activity.get': { t: 'activity.get', requestId: 'x-activity.get', id: 'turn:t1' },
  'goal.list': { t: 'goal.list', requestId: 'x-goal.list' },
  'ideas.get': { t: 'ideas.get', requestId: 'x-ideas.get' },
  'ideas.regenerate': { t: 'ideas.regenerate', requestId: 'x-ideas.regenerate' },
  'ideas.seen': { t: 'ideas.seen', requestId: 'x-ideas.seen' },
  'ideas.feedback': { t: 'ideas.feedback', requestId: 'x-ideas.feedback', ideaId: 'i1', kind: 'not_interested' },
  'ideas.start': { t: 'ideas.start', requestId: 'x-ideas.start', catalogId: 'shop-big' },
  'ideas.configure': { t: 'ideas.configure', requestId: 'x-ideas.configure', settings: { count: 3 } },
  'goal.get': { t: 'goal.get', requestId: 'x-goal.get', goalId: 'goal_x' },
  'goal.setStatus': { t: 'goal.setStatus', requestId: 'x-goal.setStatus', goalId: 'goal_x', status: 'paused' },
  'settings.get': { t: 'settings.get', requestId: 'x-settings.get' },
  'settings.set': { t: 'settings.set', requestId: 'x-settings.set', timeZone: null },
  'models.list': { t: 'models.list', requestId: 'x-models.list' },
  'usage.get': { t: 'usage.get', requestId: 'x-usage.get' },
  'credentials.list': { t: 'credentials.list', requestId: 'x-credentials.list' },
  'credentials.save': {
    t: 'credentials.save',
    requestId: 'x-credentials.save',
    site: 'example.com',
    username: 'ada',
    password: 'secret',
  },
  'credentials.delete': { t: 'credentials.delete', requestId: 'x-credentials.delete', id: 'c1' },
  'connectors.get': { t: 'connectors.get', requestId: 'x-connectors.get' },
  'connectors.addServer': {
    t: 'connectors.addServer',
    requestId: 'x-connectors.addServer',
    name: 'Notes',
    url: 'https://notes.example/mcp',
  },
  'connectors.setEnabled': {
    t: 'connectors.setEnabled',
    requestId: 'x-connectors.setEnabled',
    id: 's1',
    enabled: false,
  },
  'connectors.removeServer': { t: 'connectors.removeServer', requestId: 'x-connectors.removeServer', id: 's1' },
  'remoteAccess.turnOn': { t: 'remoteAccess.turnOn', requestId: 'x-remoteAccess.turnOn' },
  'remoteAccess.turnOff': { t: 'remoteAccess.turnOff', requestId: 'x-remoteAccess.turnOff' },
  'remoteAccess.signOut': { t: 'remoteAccess.signOut', requestId: 'x-remoteAccess.signOut' },
  'remoteAccess.share': { t: 'remoteAccess.share', requestId: 'x-remoteAccess.share', mode: 'serve' },
  'request.answer': { t: 'request.answer', requestId: 'x-request.answer', itemId: 'q1', answer: { answers: {} } },
  'chatgpt.get': { t: 'chatgpt.get', requestId: 'x-chatgpt.get' },
  'chatgpt.signIn': { t: 'chatgpt.signIn', requestId: 'x-chatgpt.signIn' },
  'chatgpt.paste': { t: 'chatgpt.paste', requestId: 'x-chatgpt.paste', url: '?code=a&state=b' },
  'chatgpt.cancel': { t: 'chatgpt.cancel', requestId: 'x-chatgpt.cancel' },
  'chatgpt.signOut': { t: 'chatgpt.signOut', requestId: 'x-chatgpt.signOut' },
};

/** The kinds the host has not built yet (their samples' requestIds start with x-). */
const NOT_YET = ['office.preview'] as const;
/** Built, but answering unavailable on a host without them wired (this test wires none of their dependencies). */
const UNWIRED = [
  ...SYSTEM_FILES_KINDS,
  ...SEARCH_KINDS,
  ...FEED_KINDS,
  ...LIBRARY_KINDS.filter(kind => kind !== 'office.preview'),
  ...SETTINGS_KINDS,
  ...SERVICES_KINDS,
  ...REQUESTS_KINDS,
  ...GOALS_KINDS,
  ...IDEAS_KINDS,
];

describe('the pages socket', () => {
  it('has a handler for every message kind', async () => {
    // Compile-time: a Handlers value must name every kind.
    const kinds: (keyof Handlers)[] = Object.keys(SAMPLES) as ClientMessageKind[];
    const p = setup();
    for (const kind of kinds) p.send(SAMPLES[kind]);
    await until(() => p.of('link.result').length === 1 && p.of('topic.created').length === 1);
    await p.conversations.idle();
    expect(p.of('error').map(error => error.message)).not.toContain('Unknown or malformed message.');
    expect(p.actions).toEqual(['takeover', 'handBack', 'dialog:false']);
    expect(p.of('chat.older')[0]).toMatchObject({ requestId: 'o1', items: [] });
  });

  it('answers every page message it has not built (or wired) yet with unavailable, echoing the requestId', () => {
    const p = setup();
    p.send({ t: 'hello', protocol: 1 });
    for (const kind of [...NOT_YET, ...UNWIRED]) p.send(SAMPLES[kind]);
    expect(p.of('error')).toEqual(
      [...NOT_YET, ...UNWIRED].map(kind => ({
        t: 'error',
        code: 'unavailable',
        message: 'This is not connected yet.',
        requestId: `x-${kind}`,
      })),
    );
    expect(p.h.sent).toEqual([]);
  });

  it('takes the remote access commands, answering settings.saved; a refusal is an input error with its text', () => {
    const calls: string[] = [];
    const p = setup(undefined, undefined, {
      remoteAccess: {
        turnOn: () => {
          throw new RemoteAccessRefusal('Available when mose runs with pnpm host:docker.');
        },
        turnOff: async () => void calls.push('turnOff'),
        signOut: async () => void calls.push('signOut'),
        share: async mode => void calls.push(`share:${mode}`),
      },
    });
    p.send({ t: 'hello', protocol: 1 });
    p.send({ t: 'remoteAccess.turnOn', requestId: 'r1' });
    p.send({ t: 'remoteAccess.share', requestId: 'r2', mode: 'funnel' });
    p.send({ t: 'remoteAccess.turnOff', requestId: 'r3' });
    p.send({ t: 'remoteAccess.signOut', requestId: 'r4' });
    expect(calls).toEqual(['share:funnel', 'turnOff', 'signOut']);
    expect(p.of('error')).toEqual([
      { t: 'error', code: 'input', message: 'Available when mose runs with pnpm host:docker.', requestId: 'r1' },
    ]);
    expect(p.of('settings.saved').map(saved => saved.requestId)).toEqual(['r2', 'r3', 'r4']);
  });

  it('refuses schedule actions for now, echoing the requestId', () => {
    const p = setup();
    p.send({ t: 'hello', protocol: 1 });
    p.send(SAMPLES['schedule.action']);
    expect(p.of('error')).toEqual([
      { t: 'error', code: 'input', message: 'Schedules are not available yet.', requestId: 'a1' },
    ]);
  });

  it('sends the heartbeat after welcome, and takes its actions; a refusal is an input error with its text', () => {
    const actions: string[] = [];
    const heartbeat = { title: 'Heartbeat check', when: 'Every day 07:00', ends: '', status: 'active' as const };
    const p = setup(undefined, undefined, {
      heartbeat: {
        view: () => heartbeat,
        act: action => {
          if (action === 'runNow') throw new InputError('It is already running.');
          actions.push(action);
        },
      },
    });
    p.send({ t: 'hello', protocol: 1 });
    expect(p.of('heartbeat')).toEqual([{ t: 'heartbeat', heartbeat }]);
    p.send({ t: 'heartbeat.action', requestId: 'h1', action: 'pause' });
    p.send({ t: 'heartbeat.action', action: 'resume' });
    p.send(SAMPLES['heartbeat.action']);
    expect(actions).toEqual(['pause', 'resume']);
    expect(p.of('error')).toEqual([{ t: 'error', code: 'input', message: 'It is already running.', requestId: 'hb1' }]);
  });

  it('answers System Files and search over memory, and a file refusal as an input error with its text', async () => {
    const { memory } = memoryFixture();
    const files = new SystemFiles({ memory });
    const p = setup(undefined, undefined, {
      files,
      search: query => searchHits(memory.search, { conversationOf: () => MAIN, titleOf: () => undefined }, query),
    });
    p.send({ t: 'hello', protocol: 1 });
    p.send({ t: 'files.list', requestId: 'f1' });
    expect(p.of('files.listing')[0]).toMatchObject({ requestId: 'f1' });
    expect(p.of('files.listing')[0]!.files.some(file => file.path === 'NOW.md')).toBe(true);
    p.send({ t: 'files.read', requestId: 'f2', path: 'NOW.md' });
    await until(() => p.of('files.content').length === 1);
    const read = p.of('files.content')[0]!;
    expect(read).toMatchObject({ requestId: 'f2', file: { path: 'NOW.md', about: { known: true } } });
    expect(read).not.toHaveProperty('saved');
    p.send({
      t: 'files.write',
      requestId: 'f3',
      path: 'NOW.md',
      content: '# NOW\n- [ ] Water the plants (2026-12-07)\n',
      version: read.file.version,
    });
    await until(() => p.of('files.content').length === 2);
    expect(p.of('files.content')[1]).toMatchObject({ requestId: 'f3', saved: true });
    expect(memory.store.read('NOW.md')).toContain('Water the plants');
    p.send({ t: 'files.write', requestId: 'f4', path: 'INDEX.md', content: 'x', version: 'v' });
    p.send({ t: 'files.read', requestId: 'f5', path: '../transcript.db' });
    await until(() => p.of('error').length === 2);
    expect(p.of('error')).toEqual([
      { t: 'error', code: 'input', message: 'This file is read-only.', requestId: 'f4' },
      { t: 'error', code: 'input', message: 'This is not a file in memory.', requestId: 'f5' },
    ]);
    p.send({ t: 'search.query', requestId: 's1', query: 'Water the plants' });
    await vi.waitFor(() => expect(p.of('search.results')).toHaveLength(1));
    expect(p.of('search.results')[0]).toMatchObject({
      requestId: 's1',
      query: 'Water the plants',
      hits: [{ kind: 'memory', target: 'NOW.md' }],
    });
    p.send({ t: 'search.query', requestId: 's2', query: 'x'.repeat(201) });
    await vi.waitFor(() => expect(p.of('error').at(-1)).toMatchObject({ code: 'input', requestId: 's2' }));
  });

  it("answers activity.get with the entry's detail, and one no longer kept as an input error", () => {
    const detail = { request: 'Find two questions', reply: 'LC 480.', lines: [{ ids: ['s1'], text: 'x', ok: true }] };
    const asked: string[] = [];
    const p = setup(undefined, undefined, {
      activity: {
        view: () => ({ entries: [], review: { quiet: false, pending: 0 } }),
        detail: id => {
          asked.push(id);
          return id === 'turn:t1' ? detail : undefined;
        },
      },
    });
    p.send({ t: 'hello', protocol: 1 });
    p.send({ t: 'activity.get', requestId: 'g1', id: 'turn:t1' });
    p.send({ t: 'activity.get', requestId: 'g2', id: 'turn:gone' });
    expect(asked).toEqual(['turn:t1', 'turn:gone']);
    expect(p.of('activity.detail')).toEqual([{ t: 'activity.detail', requestId: 'g1', id: 'turn:t1', detail }]);
    expect(p.of('error')).toEqual([
      { t: 'error', code: 'input', message: 'This activity is no longer kept.', requestId: 'g2' },
    ]);
  });

  it('says hello with the main chat and the topic list', () => {
    const p = setup();
    p.send({ t: 'hello', protocol: 1 });
    expect(p.received.map(m => m.t)).toEqual(['welcome', 'chat.reset', 'chat.model', 'browser.holder', 'chat.topics']);
    expect(p.of('chat.reset')[0]).not.toHaveProperty('conversation');
  });

  it("sends the browser's state after its holder when the host has it", () => {
    const browser = {
      connected: true,
      url: 'https://shop.example/',
      dialog: { type: 'confirm', message: 'Leave this page?' },
      textFocus: false,
    };
    const p = setup(undefined, undefined, { browser: () => browser });
    p.send({ t: 'hello', protocol: 1 });
    expect(p.received.map(m => m.t)).toEqual([
      'welcome',
      'chat.reset',
      'chat.model',
      'browser.holder',
      'browser.state',
      'chat.topics',
    ]);
    expect(p.of('browser.state')).toEqual([{ t: 'browser.state', ...browser }]);
  });

  it('sends the schedules, Activity, takeovers and identity after welcome when the host has them', () => {
    const entry = {
      id: 'f1',
      conversation: 'topic-1',
      kind: 'run' as const,
      title: 'Watch',
      summary: 'Price fell.',
      at: '2026-12-07T08:00:00.000Z',
      status: 'done' as const,
      kept: true,
      review: 'pending' as const,
    };
    const review = { nextAt: '2026-12-08T07:00:00.000Z', quiet: true, pending: 1 };
    const takeovers = [{ tookOverAt: '2026-12-07T09:00:00.000Z', conversation: 'topic-1' }];
    const p = setup(undefined, undefined, {
      schedules: () => [],
      activity: { view: () => ({ entries: [entry], review }), detail: () => undefined },
      takeovers: () => takeovers,
      identity: () => ({ name: 'Mose', inboxCount: 0 }),
    });
    p.send({ t: 'hello', protocol: 1 });
    expect(p.received.map(m => m.t)).toEqual([
      'welcome',
      'chat.reset',
      'chat.model',
      'browser.holder',
      'chat.topics',
      'schedules',
      'activity',
      'takeovers',
      'identity',
    ]);
    expect(p.received.slice(-3)).toEqual([
      { t: 'activity', entries: [entry], review },
      { t: 'takeovers', takeovers },
      { t: 'identity', name: 'Mose', inboxCount: 0 },
    ]);
  });

  it('creates a topic with its first message, then answers with its history; the topic can be renamed and opened', async () => {
    const p = setup();
    p.send({ t: 'hello', protocol: 1 });
    p.send({ t: 'topic.create', requestId: 'c1', text: 'Plan the week' });
    await until(() => p.of('chat.reset').length === 2);
    const created = p.of('topic.created')[0]!;
    expect(created.requestId).toBe('c1');
    const id = created.conversation;
    const reset = p.of('chat.reset')[1]!;
    expect(reset.conversation).toBe(id);
    expect(reset.items[0]).toMatchObject({ kind: 'user', text: 'Plan the week' });
    // Its list entry and its events reach every page (this one is the only page here, via the harness's broadcast).
    expect(p.h.topics()[0]).toMatchObject({ id, title: 'Plan the week' });
    await p.conversations.idle();
    p.send({ t: 'topic.update', requestId: 'u1', conversation: id, title: 'Week plan', archived: true });
    expect(p.h.topics()[0]).toMatchObject({ title: 'Week plan', archived: true });
    p.send({ t: 'chat.send', conversation: id, text: 'more', requestId: 's1' });
    await p.conversations.idle();
    p.send({ t: 'conversation.load', requestId: 'g1', conversation: id });
    const loaded = p.of('chat.reset').at(-1)!;
    expect(loaded).toMatchObject({ conversation: id, requestId: 'g1' });
    expect(loaded.items.filter(item => item.kind === 'user')).toHaveLength(2);
    p.send({ t: 'topic.delete', requestId: 'd1', conversation: id });
    await until(() => p.h.topics().length === 0);
  });

  it('echoes the requestId of every refused request', async () => {
    const p = setup();
    p.send({ t: 'chat.send', text: 'before hello', requestId: 'early' });
    expect(p.of('error').at(-1)).toMatchObject({ code: 'protocol', requestId: 'early' });
    p.send({ t: 'hello', protocol: 1 });
    p.send({ t: 'chat.send', text: 'x', conversation: 'nope', requestId: 'r1' });
    p.send({ t: 'chat.send', text: '   ', requestId: 'r2' });
    p.send({ t: 'chat.send', text: 'x'.repeat(16_001), requestId: 'r3' });
    p.send({
      t: 'topic.create',
      text: 'with a picture',
      images: [{ data: 'data:image/png;base64,AA' }],
      requestId: 'r4',
    });
    p.send({ t: 'topic.update', conversation: 'main', title: 'Mine', requestId: 'r5' });
    p.send({ t: 'topic.update', conversation: 'nope', title: 'x'.repeat(121), requestId: 'r6' });
    p.send({ t: 'topic.delete', conversation: 'main', requestId: 'r7' });
    p.send({ t: 'topic.delete', conversation: 'nope', requestId: 'r8' });
    p.send({ t: 'conversation.older', conversation: 'nope', before: 'x', requestId: 'r9' });
    p.send({ t: 'chat.send', text: 42, requestId: 'r10' });
    p.send({ t: 'conversation.load', conversation: 'nope', requestId: 'r11' });
    // chat.send refuses images the same way (without the workspace they cannot be saved).
    p.send({
      t: 'chat.send',
      text: 'with a picture',
      images: [{ data: 'data:image/png;base64,AA' }],
      requestId: 'r12',
    });
    await until(() => p.of('error').length >= 13);
    const errors = p.of('error').slice(1);
    expect(errors.map(error => error.requestId).sort()).toEqual(
      ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9', 'r10', 'r11', 'r12'].sort(),
    );
    expect(errors.find(error => error.requestId === 'r4')!.message).toBe(
      errors.find(error => error.requestId === 'r12')!.message,
    );
    const pictures = ['r4', 'r12'];
    expect(errors.every(error => error.code === (pictures.includes(error.requestId!) ? 'unavailable' : 'input'))).toBe(
      true,
    );
    expect(p.h.topics()).toEqual([]);
  });

  it('without the workspace, refuses a message with files as unavailable, echoing its requestId', async () => {
    const p = setup();
    p.send({ t: 'hello', protocol: 1 });
    const files = [{ path: '/work/uploads/2026-12-07/1-plan.pdf', name: 'plan.pdf', kind: 'pdf', size: 10 }];
    p.send({ t: 'chat.send', text: 'Here it is', files, requestId: 'f1' });
    p.send({ t: 'chat.send', text: '', files, requestId: 'f2' });
    p.send({ t: 'topic.create', text: 'A topic with a file', files, requestId: 'f3' });
    await until(() => p.of('error').length >= 3);
    expect(p.of('error')).toEqual(
      ['f1', 'f2', 'f3'].map(requestId => ({
        t: 'error',
        code: 'unavailable',
        message: expect.any(String),
        requestId,
      })),
    );
    await p.conversations.idle();
    expect(p.conversations.main.snapshot().items).toEqual([]);
    expect(p.h.topics()).toEqual([]);
    expect(p.of('topic.created')).toEqual([]);
  });

  it('keeps the links whose card the user kept, only those in the text, and gives the model the text alone', async () => {
    const p = setup();
    p.send({ t: 'hello', protocol: 1 });
    const text = 'Is this one good? https://shop.example/filter';
    p.send({
      t: 'chat.send',
      text,
      links: [
        'https://shop.example/filter',
        'https://elsewhere.example/',
        'javascript:alert(1)',
        'https://shop.example/filter',
      ],
      requestId: 'l1',
    });
    await p.conversations.idle();
    const user = p.conversations.main.snapshot().items.find(item => item.kind === 'user');
    expect(user).toMatchObject({ kind: 'user', text, links: ['https://shop.example/filter'] });
    // chat.reset carries them too, as the page loads the history.
    p.send({ t: 'conversation.load', requestId: 'g1', conversation: 'main' });
    await until(() => p.of('chat.reset').some(reset => reset.requestId === 'g1'));
    const reset = p.of('chat.reset').find(message => message.requestId === 'g1')!;
    expect(reset.items.find(item => item.kind === 'user')).toMatchObject({ links: ['https://shop.example/filter'] });
    // The model reads the user's words; the card is the page's alone.
    expect(JSON.stringify(p.h.scripted.calls[0]!.prompt)).not.toContain('elsewhere.example');
    // No link the text holds: the item has none.
    p.send({ t: 'chat.send', text: 'no links here', links: ['https://shop.example/filter'], requestId: 'l2' });
    await p.conversations.idle();
    const second = p.conversations.main.snapshot().items.filter(item => item.kind === 'user')[1];
    expect(second).toMatchObject({ text: 'no links here' });
    expect(second).not.toHaveProperty('links');
  });

  it('with the workspace, saves a message’s images, shows its own thumbnails and shows the model the files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mose-pages-images-'));
    try {
      const work = new MemoryWorkFiles();
      const workspace = new Workspace({ files: work, stateDir: dir, log: () => {} });
      const p = setup(undefined, { wiring: () => ({ media: workspace.files }) }, { workspace });
      p.send({ t: 'hello', protocol: 1 });
      const bytes = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#2050c0' } })
        .png()
        .toBuffer();
      const data = `data:image/png;base64,${bytes.toString('base64')}`;
      // The page's own thumbnail is not trusted: the host makes one.
      p.send({
        t: 'chat.send',
        text: 'What is this?',
        images: [{ data, name: 'blue.png', thumb: 'x' }],
        requestId: 'i1',
      });
      const userItem = () => p.conversations.main.snapshot().items.find(item => item.kind === 'user');
      await until(() => userItem() !== undefined);
      await p.conversations.idle();
      const user = userItem() as Extract<ChatItem, { kind: 'user' }>;
      const [image] = user.images!;
      expect(image).toEqual({
        thumb: expect.stringMatching(/^data:image\/jpeg;base64,/),
        path: expect.stringMatching(/^\/work\/uploads\/\d{4}-\d{2}-\d{2}\/[0-9a-f]{8}-blue\.png$/),
        name: 'blue.png',
      });
      expect(work.files.get(image!.path!)!.bytes.equals(bytes)).toBe(true);
      expect(workspace.uploads.list()).toEqual([
        expect.objectContaining({ path: image!.path, name: 'blue.png', kind: 'png', conversation: 'main' }),
      ]);
      const last = p.h.scripted.calls[0]!.prompt.at(-1);
      const file = last.content.find((part: any) => part.type === 'file');
      expect(file).toMatchObject({ mediaType: 'image/png', filename: 'blue.png' });
      expect(Buffer.from(file.data.type === 'data' ? file.data.data : file.data).equals(bytes)).toBe(true);
      // chat.reset carries the same item, as pages and iOS load the history.
      p.send({ t: 'conversation.load', requestId: 'l1', conversation: 'main' });
      await until(() => p.of('chat.reset').some(reset => reset.requestId === 'l1'));
      const reset = p.of('chat.reset').find(message => message.requestId === 'l1')!;
      expect(reset.items.find(item => item.kind === 'user')).toMatchObject({ images: [image] });

      // A topic started with only a picture is named after it; a bad picture is refused before anything is saved.
      p.send({ t: 'topic.create', text: '', images: [{ data, name: 'blue.png' }], requestId: 't1' });
      await until(() => p.of('topic.created').length === 1);
      expect(p.conversations.topics()[0]!.title).toBe('blue.png');
      const saved = work.files.size;
      p.send({ t: 'chat.send', text: 'x', images: [{ data: 'data:image/jpeg;base64,AAAA' }], requestId: 'i2' });
      await until(() => p.of('error').some(error => error.requestId === 'i2'));
      expect(p.of('error').find(error => error.requestId === 'i2')).toMatchObject({ code: 'input' });
      expect(work.files.size).toBe(saved);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('takes a refused message’s images back out of /work', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mose-pages-images-'));
    try {
      const work = new MemoryWorkFiles();
      const workspace = new Workspace({ files: work, stateDir: dir, log: () => {} });
      // Images need a conversation that can read them: without its media the message is refused after saving.
      const p = setup(undefined, {}, { workspace });
      p.send({ t: 'hello', protocol: 1 });
      const bytes = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#000' } })
        .png()
        .toBuffer();
      p.send({
        t: 'chat.send',
        text: 'x',
        images: [{ data: `data:image/png;base64,${bytes.toString('base64')}` }],
        requestId: 'i1',
      });
      await until(() => p.of('error').some(error => error.requestId === 'i1'));
      expect(p.of('error').find(error => error.requestId === 'i1')).toMatchObject({ code: 'input' });
      expect(work.calls.some(call => call.startsWith('write /work/uploads/'))).toBe(true);
      expect(work.files.size).toBe(0);
      expect(workspace.uploads.list()).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('with the workspace, a message keeps its files as cards and the agent gets their /work paths', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mose-pages-work-'));
    try {
      const workspace = new Workspace({ files: new MemoryWorkFiles(), stateDir: dir, log: () => {} });
      const p = setup(undefined, undefined, { workspace });
      p.send({ t: 'hello', protocol: 1 });
      p.send({
        t: 'uploads.add',
        requestId: 'u1',
        files: [{ name: 'notes.txt', data: Buffer.from('Buy milk').toString('base64') }],
      });
      await until(() => p.of('uploads.listing').length === 1);
      const [upload] = p.of('uploads.listing')[0]!.uploads;
      expect(upload).toMatchObject({
        name: 'notes.txt',
        kind: 'txt',
        path: expect.stringMatching(/^\/work\/uploads\//),
      });
      const files = [{ path: upload!.path, name: 'renamed by the page.txt', kind: 'txt' }];

      p.send({ t: 'chat.send', text: '', files, requestId: 'f1' });
      const userItem = () => p.conversations.main.snapshot().items.find(item => item.kind === 'user');
      await until(() => userItem() !== undefined);
      await p.conversations.idle();
      const user = userItem();
      expect(user).toMatchObject({
        text: '',
        files: [{ path: upload!.path, name: 'notes.txt', kind: 'txt', size: 8 }],
      });
      const prompt = JSON.stringify(p.h.scripted.calls[0]!.prompt.at(-1));
      expect(prompt).toContain(upload!.path);
      expect(prompt).toContain('Buy milk');

      // A topic started with a file and no words is named after it; a path the Library does not list is refused.
      p.send({ t: 'topic.create', text: '', files, requestId: 'f2' });
      await until(() => p.of('topic.created').length === 1);
      expect(p.conversations.topics()[0]!.title).toBe('renamed by the page.txt');
      p.send({ t: 'chat.send', text: 'x', files: [{ ...files[0]!, path: '/work/documents/a.md' }], requestId: 'f3' });
      await until(() => p.of('error').some(error => error.requestId === 'f3'));
      expect(p.of('error').find(error => error.requestId === 'f3')).toMatchObject({ code: 'input' });

      // The Library: documents, workspace files (their errors in asset.result), and Office previews not yet.
      p.send({ t: 'doc.list', requestId: 'd1' });
      p.send({ t: 'doc.get', requestId: 'd2', docId: '/work/documents/../../etc/passwd.md' });
      p.send({ t: 'asset.get', requestId: 'a1', path: '/work/../etc/passwd' });
      p.send({ t: 'office.preview', requestId: 'o1', path: '/work/a.docx' });
      await until(() => p.of('asset.result').length === 1 && p.of('doc.listing').length === 1);
      expect(p.of('doc.listing')[0]!.docs).toEqual([]);
      expect(p.of('asset.result')[0]).toMatchObject({ requestId: 'a1', error: { code: 'invalid_path' } });
      expect(p.of('error').find(error => error.requestId === 'd2')).toMatchObject({ code: 'input' });
      expect(p.of('error').find(error => error.requestId === 'o1')).toMatchObject({ code: 'unavailable' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('applies a page’s chat messages in the order they came, and gives an upload its conversation once taken', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mose-pages-order-'));
    try {
      const files = new MemoryWorkFiles();
      const workspace = new Workspace({ files, stateDir: dir, log: () => {} });
      const p = setup(undefined, undefined, { workspace });
      p.send({ t: 'hello', protocol: 1 });
      p.send({ t: 'uploads.add', requestId: 'u1', files: [{ name: 'notes.txt', data: 'QnV5IG1pbGs=' }] });
      await until(() => p.of('uploads.listing').length === 1);
      const { uploads, added } = p.of('uploads.listing')[0]!;
      expect(added).toEqual([uploads[0]!.path]);
      const file = { path: uploads[0]!.path, name: 'notes.txt', kind: 'txt' };
      const main = p.conversations.main;
      const [send, interrupt] = [main.send.bind(main), main.interrupt.bind(main)];
      const order: string[] = [];

      // A message the conversation refuses (here: no model) leaves the upload in the Library.
      main.send = async () => {
        throw new InputError('No model is configured, so the agent cannot answer yet.');
      };
      p.send({ t: 'chat.send', text: 'x', files: [file], requestId: 'f0' });
      await until(() => p.of('error').length === 1);
      expect(workspace.uploads.list()[0]!.conversation).toBe('library');

      main.send = async (text, options) => {
        order.push(text);
        return send(text, options);
      };
      main.interrupt = async () => {
        order.push('stop');
        return interrupt();
      };
      // The files' first read is slow (the box's file service starting): Stop and the next message wait for it.
      const release = deferred();
      const read = files.read.bind(files);
      files.read = async path => {
        await release.promise;
        return read(path);
      };
      p.send({ t: 'chat.send', text: 'first', files: [file], requestId: 'f1' });
      p.send({ t: 'chat.interrupt' });
      p.send({ t: 'chat.send', text: 'second', requestId: 'f2' });
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(order).toEqual([]);
      release.resolve();
      await until(() => order.length === 3);
      expect(order).toEqual(['first', 'stop', 'second']);
      expect(workspace.uploads.list()[0]!.conversation).toBe(MAIN);
      await p.conversations.idle();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('announces a topic only after its first message is in, and leaves none when that message is refused', async () => {
    const p = setup();
    p.send({ t: 'hello', protocol: 1 });
    p.received.length = 0;
    p.send({ t: 'topic.create', requestId: 'c1', text: 'Plan the week' });
    await until(() => p.of('topic.created').length === 1);
    const id = p.of('topic.created')[0]!.conversation;
    const index = (match: (m: ServerMessage) => boolean) => p.received.findIndex(match);
    const firstMessage = index(m => m.t === 'chat.item' && m.conversation === id && m.item.kind === 'user');
    expect(firstMessage).toBeGreaterThanOrEqual(0);
    expect(index(m => m.t === 'topic.created')).toBeGreaterThan(firstMessage);
    await p.conversations.idle();

    // The first message cannot be taken (here: handing the browser back fails): no topic, only the error.
    const refused = setup(undefined, {
      wiring: () => ({
        browserWaiting: () => true,
        userReply: async () => {
          throw new Error('handback failed');
        },
      }),
    });
    refused.send({ t: 'hello', protocol: 1 });
    refused.send({ t: 'topic.create', requestId: 'c2', text: 'Never kept' });
    await until(() => refused.of('error').length === 1);
    expect(refused.of('error')[0]).toMatchObject({ code: 'chat', requestId: 'c2' });
    expect(refused.of('topic.created')).toEqual([]);
    expect(refused.conversations.topics()).toEqual([]);
    expect(refused.h.store.conversations().map(record => record.kind)).toEqual(['main']);
  });

  it('gives a page that opens a conversation mid-answer the text so far, which later deltas continue', async () => {
    const pause = deferred();
    const p = setup([{ stream: ['The answer ', 'is ', pause.promise, 'forty-', 'two.'] }]);
    p.send({ t: 'hello', protocol: 1 });
    p.send({ t: 'chat.send', text: 'what is it?', requestId: 's1' });
    await until(() => p.of('chat.delta').length === 1);
    p.send({ t: 'conversation.load', requestId: 'g1', conversation: 'main' });
    const reset = p.of('chat.reset').at(-1)!;
    expect(reset.requestId).toBe('g1');
    const shown = reset.items.find(item => item.kind === 'agent') as { id: string; text: string };
    expect(shown.text).toBe('The answer is ');
    // What the page does from here: append each later delta to the item it has.
    const seen = p.received.length;
    pause.resolve();
    await p.conversations.idle();
    let text = shown.text;
    for (const m of p.received.slice(seen)) if (m.t === 'chat.delta' && m.id === shown.id) text += m.delta;
    expect(text).toBe('The answer is forty-two.');
    expect(p.h.store.forConversation('main').item(shown.id)).toMatchObject({ text: 'The answer is forty-two.' });
  });

  it('sends each conversation its own context use, and puts it in its chat.reset', async () => {
    const p = setup(undefined, { wiring: () => ({ contextWindow: 1000 }) });
    p.send({ t: 'hello', protocol: 1 });
    p.send({ t: 'topic.create', requestId: 'c1', text: 'A topic' });
    await until(() => p.of('topic.created').length === 1);
    const id = p.of('topic.created')[0]!.conversation;
    await p.conversations.idle();
    p.send({ t: 'chat.send', text: 'main too', requestId: 's1' });
    await p.conversations.idle();
    const contexts = p.of('chat.context');
    expect(contexts.map(m => m.conversation)).toEqual([id, undefined]);
    expect(contexts[0]!.context).toMatchObject({ window: 1000 });
    expect(contexts[1]!.context.used).toBeGreaterThan(contexts[0]!.context.used);
    p.send({ t: 'conversation.load', requestId: 'g1', conversation: id });
    expect(p.of('chat.reset').at(-1)!.context).toEqual(contexts[0]!.context);
    p.send({ t: 'conversation.load', requestId: 'g2', conversation: 'main' });
    expect(p.of('chat.reset').at(-1)!.context).toEqual(contexts[1]!.context);
    // The model state says nothing about context any more.
    for (const m of p.of('chat.model')) expect(m).not.toHaveProperty('context');
  });

  it("sends the host's own chat.reset of a conversation only to the pages that hold it", async () => {
    const p = setup();
    const other = socket();
    p.pages.attach(other.ws as unknown as WebSocketConnection, 'session');
    p.send({ t: 'hello', protocol: 1 });
    other.ws.onText(JSON.stringify({ t: 'hello', protocol: 1 }));
    p.send({ t: 'topic.create', requestId: 'c1', text: 'A topic' });
    await until(() => p.of('topic.created').length === 1);
    const id = p.of('topic.created')[0]!.conversation;
    await p.conversations.idle();
    const resets = (received: ServerMessage[]) => received.filter(m => m.t === 'chat.reset').length;
    const [mine, theirs] = [resets(p.received), resets(other.received)];
    const topic = p.conversations.get(id)!;
    p.pages.broadcast({ t: 'chat.reset', ...topic.snapshot(), conversation: id });
    expect([resets(p.received), resets(other.received)]).toEqual([mine + 1, theirs]);
    // Main is held by every page; a topic once a page loads it.
    p.pages.broadcast({ t: 'chat.reset', ...p.conversations.main.snapshot() });
    expect([resets(p.received), resets(other.received)]).toEqual([mine + 2, theirs + 1]);
    other.ws.onText(JSON.stringify({ t: 'conversation.load', requestId: 'g1', conversation: id }));
    p.pages.broadcast({ t: 'chat.reset', ...topic.snapshot(), conversation: id });
    expect([resets(p.received), resets(other.received)]).toEqual([mine + 3, theirs + 3]);
  });

  it('keeps a page still taking the largest reply, and drops one that cannot keep up', () => {
    const asset = { path: '/work/a.png', name: 'a.png', mime: 'image/png', size: MAX_ASSET_BYTES, kind: 'image' };
    const largest = { t: 'asset.result', requestId: 'r'.repeat(64), asset: { ...asset, version: 'v'.repeat(64) } };
    const data = Buffer.alloc(MAX_ASSET_BYTES).toString('base64');
    expect(JSON.stringify({ ...largest, asset: { ...largest.asset, data } }).length).toBeLessThanOrEqual(MAX_REPLY);
    const p = setup();
    p.send({ t: 'hello', protocol: 1 });
    p.ws.bufferedBytes = MAX_REPLY + 1024 * 1024;
    p.pages.broadcast({ t: 'browser.holder', holder: 'agent' });
    expect(p.ws.closed).toBeUndefined();
    p.ws.bufferedBytes = MAX_BUFFERED + 1;
    p.pages.broadcast({ t: 'browser.holder', holder: 'agent' });
    expect(p.ws.closed).toBe(1013);
  });

  it('answers a Stop that fails with an error, never an unhandled rejection', async () => {
    const p = setup();
    p.send({ t: 'hello', protocol: 1 });
    p.conversations.main.interrupt = async () => {
      throw new Error('store closed');
    };
    p.send({ t: 'chat.interrupt' });
    await until(() => p.of('error').length === 1);
    expect(p.of('error')[0]).toMatchObject({ code: 'internal' });
  });
});
