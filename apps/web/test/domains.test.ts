import { MAIN } from '@mose/protocol';
import { describe, expect, it } from 'vitest';
import { appReducer, INITIAL_STATE } from '@/lib/connection/app-state.ts';
import { isUnavailable, markUnavailable } from '@/lib/connection/domain.ts';
import { domainsReducer, INITIAL_DOMAINS } from '@/lib/connection/domains.ts';
import { Session } from '@/lib/connection/session.ts';
import { HostError } from '@/lib/connection/transport.ts';
import { type FakeSocket, fakeTransport, settle } from './helpers.tsx';

async function openSession() {
  const { transport, sockets } = fakeTransport({ retryMs: 5 });
  const session = new Session(transport);
  session.start();
  await settle();
  const socket = sockets[0]!;
  socket.open();
  return { session, socket, sockets };
}

/** The newest message the page sent, with its requestId. */
const last = (socket: FakeSocket) => socket.sent.at(-1) as { t: string; requestId: string };

const settings = { timeZone: 'Asia/Shanghai', defaultTimeZone: 'UTC', custom: true };

describe('the page domains', () => {
  it('marks a domain the host has not built, with no failure toast, until a request in it succeeds', async () => {
    const { session, socket } = await openSession();
    const docs = session.domains.library.listDocs();
    const asked = last(socket);
    expect(asked.t).toBe('doc.list');
    socket.receive({
      t: 'error',
      code: 'unavailable',
      message: 'This is not connected yet.',
      requestId: asked.requestId,
    });
    const error = await docs.catch((failure: unknown) => failure);
    expect(isUnavailable(error)).toBe(true);
    expect(session.store.get().unavailable).toEqual({ library: true });
    expect(session.store.get().failure).toBeNull();

    // Another domain is not affected; the same domain answering clears it.
    const again = session.domains.library.listDocs();
    socket.receive({ t: 'doc.listing', requestId: last(socket).requestId, docs: [] });
    expect(await again).toEqual([]);
    expect(session.store.get().unavailable).toEqual({});
  });

  it('passes other refusals on with their code, and leaves the domain unmarked', async () => {
    const { session, socket } = await openSession();
    const write = session.domains.systemFiles.write('SOUL.md', '# Soul', 'v1');
    socket.receive({ t: 'error', code: 'input', message: 'The file changed.', requestId: last(socket).requestId });
    const error = await write.catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(HostError);
    expect((error as HostError).code).toBe('input');
    expect(isUnavailable(error)).toBe(false);
    expect(session.store.get().unavailable).toEqual({});
  });

  it("asks for one Activity entry's detail; an entry no longer kept rejects with no failure toast", async () => {
    const { session, socket } = await openSession();
    const detail = session.domains.feed.detail('turn:t1');
    expect(last(socket)).toMatchObject({ t: 'activity.get', id: 'turn:t1' });
    const answer = { request: 'Two questions', reply: 'LC 480.' };
    socket.receive({ t: 'activity.detail', requestId: last(socket).requestId, id: 'turn:t1', detail: answer });
    expect(await detail).toEqual(answer);
    const gone = session.domains.feed.detail('turn:gone');
    socket.receive({
      t: 'error',
      code: 'input',
      message: 'This activity is no longer kept.',
      requestId: last(socket).requestId,
    });
    await expect(gone).rejects.toThrow('This activity is no longer kept.');
    expect(session.store.get().failure).toBeNull();
  });

  it('refuses an answer of the wrong kind', async () => {
    const { session, socket } = await openSession();
    const hits = session.domains.search.query('ada');
    socket.receive({ t: 'doc.listing', requestId: last(socket).requestId, docs: [] });
    await expect(hits).rejects.toThrow('Unexpected answer from the host');
  });

  it('never toasts an unavailable error, even one no request waits for', async () => {
    const { session, socket } = await openSession();
    socket.receive({ t: 'error', code: 'unavailable', message: 'This is not connected yet.', requestId: 'gone' });
    expect(session.store.get().failure).toBeNull();
    socket.receive({ t: 'error', code: 'internal', message: 'That did not work. Try again.' });
    expect(session.store.get().failure?.text).toBe('That did not work. Try again.');
  });

  it('asks again after a reconnect: the marks clear', async () => {
    const { session, socket } = await openSession();
    const usage = session.domains.settings.usage();
    socket.receive({ t: 'error', code: 'unavailable', message: 'x', requestId: last(socket).requestId });
    await usage.catch(() => {});
    expect(session.store.get().unavailable).toEqual({ settings: true });
    socket.drop();
    expect(session.store.get().unavailable).toEqual({});
  });

  it('keeps the settings the host pushes, and the ones it answers with', async () => {
    const { session, socket } = await openSession();
    socket.receive({ t: 'settings', ...settings });
    expect(session.store.get().settings.state).toEqual(settings);
    const read = session.domains.settings.get();
    socket.receive({ t: 'settings', ...settings, custom: false, requestId: last(socket).requestId });
    expect(await read).toEqual({ ...settings, custom: false });
    expect(session.store.get().settings.state).toEqual({ ...settings, custom: false });
  });

  it('keeps the uploads every listing answers with', async () => {
    const { session, socket } = await openSession();
    const upload = { path: 'uploads/a.png', name: 'a.png', kind: 'png', uploadedAt: 'x', conversation: MAIN };
    const renamed = session.domains.library.renameUpload('uploads/a.png', 'b.png');
    expect(last(socket)).toMatchObject({ t: 'uploads.rename', path: 'uploads/a.png', name: 'b.png' });
    socket.receive({
      t: 'uploads.listing',
      requestId: last(socket).requestId,
      uploads: [{ ...upload, name: 'b.png' }],
    });
    await renamed;
    expect(session.store.get().library.uploads).toEqual([{ ...upload, name: 'b.png' }]);
  });

  it('answers a request card in its conversation', async () => {
    const { session, socket } = await openSession();
    const answered = session.domains.requests.answerChoice('t1', 'q1', { a: { selected: ['x'] } });
    expect(last(socket)).toMatchObject({
      t: 'request.answer',
      conversation: 't1',
      itemId: 'q1',
      answer: { answers: { a: { selected: ['x'] } } },
    });
    socket.receive({ t: 'request.answered', requestId: last(socket).requestId, itemId: 'q1' });
    await answered;
    void session.domains.requests.answerCredential(MAIN, 'c1', { action: 'self' });
    expect(last(socket)).not.toHaveProperty('conversation');
  });

  it('hears every open, the conversation already shown included', async () => {
    const { session } = await openSession();
    const opened: string[] = [];
    const stop = session.onOpen(conversation => opened.push(conversation));
    session.open(MAIN);
    session.open(MAIN);
    stop();
    session.open(MAIN);
    expect(opened).toEqual([MAIN, MAIN]);
  });
});

describe('the domains reducer', () => {
  it('leaves the state as it is for a message no domain takes', () => {
    expect(domainsReducer(INITIAL_DOMAINS, { t: 'browser.holder', holder: 'user' })).toBe(INITIAL_DOMAINS);
    const state = appReducer(INITIAL_STATE, { t: 'welcome', protocol: 1, agentName: 'Mose' });
    expect(appReducer(state, { t: 'doc.listing', requestId: 'r1', docs: [] })).toBe(state);
  });

  it('marks and clears a domain without touching the others', () => {
    const marked = markUnavailable({}, 'search', true);
    expect(marked).toEqual({ search: true });
    expect(markUnavailable(marked, 'search', true)).toBe(marked);
    expect(markUnavailable(markUnavailable(marked, 'library', true), 'search', false)).toEqual({ library: true });
  });
});
