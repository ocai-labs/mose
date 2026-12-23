// The composer's message with files: the files go up into the Library, then the message; leaving the conversation
// meanwhile neither loses nor repeats it, and what was added meanwhile stays.
import { type ChatFile, MAIN, MAX_FILES, type UploadListing } from '@mose/protocol';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Composer } from '@/components/chat-view/composer.tsx';
import { firstFreeId } from '@/hooks/use-composer-files.ts';
import { fileKindOf, type PendingFile, uploadedFiles } from '@/lib/chat/attachments.ts';
import type { PreparedImage } from '@/lib/chat/images.ts';
import { AppContext } from '@/lib/connection/context.ts';
import { NEW_TOPIC } from '@/lib/connection/conversations.ts';
import { notSent } from '@/lib/connection/files-message.ts';
import { mergeDraft, Session } from '@/lib/connection/session.ts';
import { type FakeSocket, fakeTransport, renderMessages, settle, turnOf } from './helpers.tsx';

// Fictional data only.
const file = (id: number, name = `note-${id}.txt`): PendingFile => ({ id, name, data: 'eA==', size: 1, kind: 'txt' });
const image = (name: string): PreparedImage => ({ data: `data:image/png;base64,${name}`, name, thumb: name });
const listed = (name: string, serial: number, extra: Partial<UploadListing> = {}): UploadListing => ({
  path: `/work/uploads/2026-12-07/${serial}-${name}`,
  name,
  kind: 'txt',
  size: 1,
  uploadedAt: `2026-12-07T10:00:0${serial}.000Z`,
  conversation: 'main',
  ...extra,
});
const ref = ({ path, name, kind, size }: UploadListing): ChatFile => ({ path, name, kind, ...(size ? { size } : {}) });

async function openSession() {
  const { transport, sockets } = fakeTransport({ retryMs: 5 });
  const session = new Session(transport);
  session.start();
  await settle();
  const socket = sockets[0]!;
  socket.open();
  socket.receive({ t: 'chat.reset', items: [], more: false, turn: turnOf('idle') });
  return { session, socket };
}
const last = (socket: FakeSocket) =>
  socket.sent.at(-1) as { t: string; requestId: string; stop?: true; text?: string; files?: { name: string }[] };
/** uploads.add's answer: the whole Library, newest first, naming the uploads it made (by default one per file sent). */
const uploaded = (
  socket: FakeSocket,
  added = (last(socket).files ?? []).map((sent, index) => listed(sent.name, index + 1)),
  older: UploadListing[] = [],
) =>
  socket.receive({
    t: 'uploads.listing',
    requestId: last(socket).requestId,
    uploads: [...added, ...older],
    added: added.map(upload => upload.path),
  });
const turn = (socket: FakeSocket, phase: 'idle' | 'working') =>
  socket.receive({ t: 'chat.reset', items: [], more: false, turn: turnOf(phase) });

/** The composer as the page draws it for a conversation, nothing run after the first render. */
function renderComposer(session: Session, conversation = MAIN) {
  session.store.set(state => ({ ...state, current: conversation }));
  return renderToStaticMarkup(
    <AppContext value={{ session }}>
      <Composer
        compact={false}
        dropRef={{ current: null }}
        onOpenBrowser={() => {}}
        reply={undefined}
        onConsumeReply={() => {}}
      />
    </AppContext>,
  );
}
const sendButton = (html: string) => html.match(/<button[^>]*aria-label="Send"[^>]*>/)?.[0] ?? '';

describe('a message with files', () => {
  it('uploads, then sends, and leaves only what was added meanwhile in the kept draft', async () => {
    const { session, socket } = await openSession();
    const sent = { draft: 'Here it is', text: 'Here it is', images: [image('cat')], files: [file(1)] };
    session.setDraft(MAIN, sent.draft);
    session.setDraftImages(MAIN, sent.images);
    session.files.setDraft(MAIN, sent.files);
    const sending = session.files.send(MAIN, sent);
    expect(last(socket)).toMatchObject({ t: 'uploads.add', files: [{ name: 'note-1.txt', data: 'eA==' }] });
    expect(session.files.sending(MAIN)).toBe(sending);
    // Added while the files go up.
    session.setDraftImages(MAIN, [...sent.images, image('dog')]);
    session.files.setDraft(MAIN, [...sent.files, file(2)]);

    // The Library holds an older file of the same name: the message takes the one just uploaded.
    const fresh = listed('note-1.txt', 2);
    uploaded(socket, [fresh], [listed('note-1.txt', 1)]);
    await expect(sending).resolves.toEqual({ message: sent, uploaded: true, went: true, error: '' });
    expect(last(socket)).toMatchObject({
      t: 'chat.send',
      text: 'Here it is',
      images: [{ data: sent.images[0]!.data }],
      files: [ref(fresh)],
    });
    expect(session.draft(MAIN)).toBe('');
    expect(session.draftImages(MAIN).map(kept => kept.name)).toEqual(['dog']);
    expect(session.files.draft(MAIN).map(kept => kept.id)).toEqual([2]);
    expect(session.files.sending(MAIN)).toBeUndefined();
  });

  it('keeps the draft when it was changed while the files went up', async () => {
    const { session, socket } = await openSession();
    session.setDraft(MAIN, 'Here it is');
    const sending = session.files.send(MAIN, {
      draft: 'Here it is',
      text: 'Here it is',
      images: [],
      files: [file(1)],
    });
    session.setDraft(MAIN, 'Here it is, and one more thing');
    uploaded(socket);
    expect((await sending).went).toBe(true);
    expect(session.draft(MAIN)).toBe('Here it is, and one more thing');
  });

  it('runs one at a time per conversation', async () => {
    const { session, socket } = await openSession();
    const message = { draft: 'a', text: 'a', images: [], files: [file(1)] };
    const first = session.files.send(MAIN, message);
    expect(session.files.send(MAIN, { ...message, files: [file(2)] })).toBe(first);
    expect(socket.sent.filter(sent => (sent as { t: string }).t === 'uploads.add')).toHaveLength(1);
  });

  it('stops the turn only if it can still be stopped when the message goes', async () => {
    const { session, socket } = await openSession();
    const message = { draft: 'a', text: 'a', images: [], files: [file(1)] };
    turn(socket, 'working');
    // Stop and send pressed while the agent works; the turn ends during the upload.
    const ended = session.files.send(MAIN, message, true);
    turn(socket, 'idle');
    uploaded(socket);
    await ended;
    expect(last(socket)).toMatchObject({ t: 'chat.send', text: 'a' });
    expect(last(socket).stop).toBeUndefined();

    turn(socket, 'working');
    const working = session.files.send(MAIN, message, true);
    uploaded(socket);
    await working;
    expect(last(socket)).toMatchObject({ t: 'chat.send', stop: true });
  });

  it('keeps everything when the upload fails, saying so without a failure toast when the host has not built it', async () => {
    const { session, socket } = await openSession();
    const message = { draft: 'a', text: 'a', images: [image('cat')], files: [file(1)] };
    session.setDraft(MAIN, 'a');
    session.setDraftImages(MAIN, message.images);
    session.files.setDraft(MAIN, message.files);
    const sending = session.files.send(MAIN, message);
    socket.receive({ t: 'error', code: 'unavailable', message: 'x', requestId: last(socket).requestId });
    await expect(sending).resolves.toMatchObject({
      uploaded: false,
      went: false,
      error: 'This feature is not connected yet.',
    });
    expect(socket.sent.some(sent => (sent as { t: string }).t === 'chat.send')).toBe(false);
    expect(session.draft(MAIN)).toBe('a');
    expect(session.draftImages(MAIN)).toEqual(message.images);
    expect(session.files.draft(MAIN)).toEqual(message.files);
    expect(session.store.get().failure).toBeNull();
  });

  it('shows a composer opened again meanwhile waiting on it, then empty once it went', async () => {
    const { session, socket } = await openSession();
    const message = { draft: 'Here it is', text: 'Here it is', images: [], files: [file(1, 'plan.txt')] };
    session.setDraft(MAIN, message.draft);
    session.files.setDraft(MAIN, message.files);
    const sending = session.files.send(MAIN, message);
    const during = renderComposer(session);
    expect(during).toContain('>Here it is</textarea>');
    expect(during).toContain('plan.txt');
    expect(sendButton(during)).toContain('disabled=""');

    uploaded(socket);
    await sending;
    const after = renderComposer(session);
    expect(after).not.toContain('Here it is');
    expect(after).not.toContain('plan.txt');
  });
});

describe('the files a message carries', () => {
  it('sends a message with only files, with no words', async () => {
    const { session, socket } = await openSession();
    const sending = session.files.send(MAIN, { draft: '', text: '', images: [], files: [file(1, 'plan.pdf')] });
    const plan = listed('plan.pdf', 1, { kind: 'pdf' });
    uploaded(socket, [plan]);
    expect((await sending).went).toBe(true);
    expect(last(socket)).toMatchObject({ t: 'chat.send', text: '', files: [ref(plan)] });
  });

  it('takes, for each file or folder, the upload the host made at its place, by path and not by name', () => {
    const folder = { ...file(2, 'letter'), kind: 'folder' as const, members: [{ path: 'a.tex', data: 'eA==' }] };
    // The host cleans names: a joiner left out, spaces collapsed.
    const added = [listed('ab.txt', 3), listed('my letter', 2, { kind: 'folder', files: 1 }), listed('a.txt', 1)];
    const sent = [file(1, 'a\u200db.txt'), { ...folder, name: 'my  letter' }, file(3, 'a.txt')];
    expect(uploadedFiles(sent, added)).toEqual([ref(added[0]!), { ...ref(added[1]!), files: 1 }, ref(added[2]!)]);
    // One missing, or a file where a folder was: nothing pairs up.
    expect(uploadedFiles(sent, added.slice(0, 2))).toBeUndefined();
    expect(uploadedFiles(sent, [added[0]!, added[2]!, added[1]!])).toBeUndefined();
  });

  it('sends a file whose name the host cleaned, and keeps the message when an upload is missing', async () => {
    const { session, socket } = await openSession();
    const odd = file(1, 'plan\u200d  v2.pdf');
    const sending = session.files.send(MAIN, { draft: '', text: '', images: [], files: [odd] });
    const plan = listed('plan v2.pdf', 1, { kind: 'pdf' });
    uploaded(socket, [plan]);
    expect((await sending).went).toBe(true);
    expect(last(socket)).toMatchObject({ t: 'chat.send', text: '', files: [ref(plan)] });

    const message = { draft: 'see', text: 'see', images: [], files: [file(2), file(3)] };
    session.setDraft(MAIN, 'see');
    session.files.setDraft(MAIN, message.files);
    const short = session.files.send(MAIN, message);
    uploaded(socket, [listed('note-2.txt', 2)]);
    await expect(short).resolves.toMatchObject({
      uploaded: false,
      went: false,
      error: expect.stringMatching(/attach/),
    });
    expect(socket.sent.filter(sent => (sent as { t: string }).t === 'chat.send')).toHaveLength(1);
    expect(session.draft(MAIN)).toBe('see');
    expect(session.files.draft(MAIN)).toEqual(message.files);
  });

  it('shows each kind on its card, an other upload as a file', () => {
    expect(fileKindOf('pdf')).toBe('pdf');
    expect(fileKindOf('folder')).toBe('folder');
    expect(fileKindOf('png')).toBe('file');
    expect(fileKindOf('toString')).toBe('file');
  });

  it('is refused by the session past the limit, and sent with a topic.create too', async () => {
    const { session, socket } = await openSession();
    const one = ref(listed('a.txt', 1));
    expect(session.send(MAIN, 'x', [], false, Array(MAX_FILES + 1).fill(one))).toBe(false);
    expect(session.send(NEW_TOPIC, '', [], false, [one])).toBe(true);
    expect(last(socket)).toMatchObject({ t: 'topic.create', text: '', files: [one] });
  });

  it('goes back to the composer, with no failure toast, when the host cannot take files yet', async () => {
    const { session, socket } = await openSession();
    const one = ref(listed('a.txt', 1));
    session.setDraft(MAIN, 'typed since');
    expect(session.send(MAIN, 'Here it is', [], false, [one])).toBe(true);
    socket.receive({ t: 'error', code: 'unavailable', message: 'x', requestId: last(socket).requestId });
    expect(session.draft(MAIN)).toBe('Here it is\n\ntyped since');

    session.send(NEW_TOPIC, 'A topic', [], false, [one]);
    socket.receive({ t: 'error', code: 'unavailable', message: 'x', requestId: last(socket).requestId });
    await settle();
    expect(session.draft(NEW_TOPIC)).toBe('A topic');
    expect(session.store.get().failure).toBeNull();
    expect(session.store.get().creatingTopic).toBe(false);
  });

  it('puts back nothing over what was typed when the message had no words', () => {
    expect(mergeDraft('', 'typed since')).toBe('typed since');
    expect(mergeDraft('Sent', '  ')).toBe('Sent');
    expect(mergeDraft('Sent', 'typed')).toBe('Sent\n\ntyped');
  });

  it('shows the files on the user message as cards, with or without words', () => {
    const files = [
      { path: '/work/uploads/2026-12-07/1-plan.pdf', name: 'plan.pdf', kind: 'pdf', size: 10 },
      { path: '/work/uploads/2026-12-07/2-letter', name: 'letter', kind: 'folder', files: 3 },
      { path: '/work/uploads/2026-12-07/3-cat.png', name: 'cat.png', kind: 'png' },
    ];
    const html = renderMessages(turnOf('idle'), [
      { id: 'u1', kind: 'user', text: '', at: '2026-12-07T10:00:00Z', files },
      { id: 'u2', kind: 'user', text: 'With words', at: '2026-12-07T10:01:00Z', files: files.slice(0, 1) },
    ]);
    for (const text of ['plan.pdf', 'PDF', 'letter', 'Folder · 3 files', 'cat.png', 'PNG file', 'With words'])
      expect(html).toContain(text);
    expect(html.match(/title="\/work\/uploads\/2026-12-07\/1-plan.pdf"/g)).toHaveLength(2);
  });
});

describe("a conversation's files", () => {
  it('stay with their conversation when another is shown', async () => {
    const { session } = await openSession();
    session.files.setDraft('topic-1', [file(4, 'plan.txt')]);
    expect(renderComposer(session, 'topic-1')).toContain('plan.txt');
    expect(renderComposer(session, 'topic-2')).not.toContain('plan.txt');
    session.files.setDraft('topic-1', []);
    expect(session.files.draft('topic-1')).toEqual([]);
  });
  it("gives new attachments ids after the kept files' ids", () => {
    expect(firstFreeId([])).toBe(0);
    expect(firstFreeId([file(4), file(2)])).toBe(5);
  });
  it('leaves what was not sent, told apart by key', () => {
    const attached = [
      { id: 1, data: 'a' },
      { id: 2, data: 'b' },
      { id: 3, data: 'a' },
    ];
    expect(notSent(attached, [{ data: 'a' }], item => item.data)).toEqual([{ id: 2, data: 'b' }]);
    expect(notSent(attached, [], item => item.data)).toEqual(attached);
  });
});
