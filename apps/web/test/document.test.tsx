import type { ChatItem } from '@mose/protocol';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { type DocItem, docFileName } from '@/components/doc-card.tsx';
import { MarkdownContent, MessageMarkdown } from '@/components/message-markdown.tsx';
import { workspacePath } from '@/components/workspace-file.tsx';
import { chatEntries } from '@/lib/chat/stream.ts';
import { AppContext } from '@/lib/connection/context.ts';
import { isUnavailable } from '@/lib/connection/domain.ts';
import { Session } from '@/lib/connection/session.ts';
import { HostError } from '@/lib/connection/transport.ts';
import { workspaceReference } from '@/lib/markdown/resource.ts';
import { type FakeSocket, fakeTransport, renderMessages, settle } from './helpers.tsx';

const doc: DocItem = {
  id: 'doc-d-1-turn-1',
  kind: 'doc',
  docId: '/work/documents/d-1.md',
  title: 'Restaurant <Comparison>',
  summary: 'A restaurant is best <b>',
  updatedAt: '2026-10-19T10:00:00.000Z',
};

async function openSession() {
  const { transport, sockets } = fakeTransport({ retryMs: 5 });
  const session = new Session(transport);
  session.start();
  await settle();
  const socket = sockets[0]!;
  socket.open();
  return { session, socket };
}

/** The newest message the page sent, with its requestId. */
const last = (socket: FakeSocket) => socket.sent.at(-1) as { t: string; requestId: string } & Record<string, unknown>;

const asset = {
  path: '/work/files/a.deck.json',
  name: 'a.deck.json',
  mime: 'application/json',
  size: 2,
  data: btoa('{}'),
  version: 'v1',
  kind: 'text' as const,
};

describe('doc cards', () => {
  it('shows doc items as rows of their own: an escaped card that does not ask for the document', () => {
    expect(chatEntries([doc as ChatItem])).toEqual([{ type: 'message', item: doc }]);
    const html = renderMessages(undefined, [doc]);
    expect(html).toContain('data-kind="doc"');
    expect(html).toContain('Restaurant &lt;Comparison&gt;');
    expect(html).toContain('A restaurant is best &lt;b&gt;');
    expect(html).toContain('Document · ');
    expect(docFileName('a/b: <c>?')).toBe('a_b_ _c__.md');
    expect(docFileName(' ')).toBe('document.md');
  });
});

describe('the preview requests', () => {
  it('asks for a document by id and resolves with its content', async () => {
    const { session, socket } = await openSession();
    const asked = session.domains.preview.getDoc('/work/documents/d-1.md');
    expect(last(socket)).toMatchObject({ t: 'doc.get', docId: '/work/documents/d-1.md' });
    const content = { docId: doc.docId, title: 'T', updatedAt: doc.updatedAt, markdown: '# T' };
    socket.receive({ t: 'doc.content', requestId: last(socket).requestId, doc: content });
    await expect(asked).resolves.toEqual(content);
  });

  it('marks previews not connected when the host has not built them, with no failure toast', async () => {
    const { session, socket } = await openSession();
    const asked = session.domains.preview.getDoc('d-2');
    socket.receive({ t: 'error', code: 'unavailable', message: 'Not yet.', requestId: last(socket).requestId });
    expect(isUnavailable(await asked.catch((error: unknown) => error))).toBe(true);
    expect(session.store.get().unavailable).toEqual({ preview: true });
    expect(session.store.get().failure).toBeNull();
  });

  it('reads, saves and converts workspace files, passing an asset error on as a HostError', async () => {
    const { session, socket } = await openSession();
    const read = session.domains.preview.getAsset(asset.path);
    expect(last(socket)).toMatchObject({ t: 'asset.get', path: asset.path });
    socket.receive({ t: 'asset.result', requestId: last(socket).requestId, asset });
    await expect(read).resolves.toEqual(asset);

    const save = session.domains.preview.saveAsset(asset.path, '{"deck":1}', 'v1');
    expect(last(socket)).toMatchObject({ t: 'asset.save', path: asset.path, data: '{"deck":1}', version: 'v1' });
    socket.receive({
      t: 'asset.result',
      requestId: last(socket).requestId,
      error: { code: 'conflict', message: 'The file changed.' },
    });
    const error = await save.catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(HostError);
    expect((error as HostError).code).toBe('conflict');
    expect((error as HostError).message).toBe('The file changed.');

    const office = session.domains.preview.officePreview('/work/files/a.docx', 'v2');
    expect(last(socket)).toMatchObject({ t: 'office.preview', path: '/work/files/a.docx', version: 'v2' });
    const converted = { ...asset, path: '/work/files/a.docx', name: 'a.pdf', mime: 'application/pdf', kind: 'file' };
    socket.receive({ t: 'office.result', requestId: last(socket).requestId, asset: converted });
    await expect(office).resolves.toEqual(converted);
  });
});

describe('workspace links in a reply', () => {
  it('opens workspace files in their preview and leaves web, mail and script links alone', () => {
    expect(workspacePath('/work/files/q3%20review.deck.json')).toBe('/work/files/q3 review.deck.json');
    expect(workspacePath('report.pdf')).toBe('/work/report.pdf');
    for (const href of ['https://example.com', 'mailto:a@b.c', '#top', 'javascript:alert(1)', 'a\\b'])
      expect(workspacePath(href)).toBeUndefined();
    const session = new Session(fakeTransport().transport);
    const html = renderToStaticMarkup(
      <AppContext value={{ session }}>
        <MessageMarkdown text="See [the deck](/work/files/q3.deck.json) and [bad](javascript:alert(1))." />
      </AppContext>,
    );
    expect(html).toContain('markdown-file-link');
    expect(html).toContain('the deck');
    expect(html).not.toContain('javascript:');
  });

  it('marks what Find in document looks for, outside code', () => {
    const html = renderToStaticMarkup(<MessageMarkdown text={'Kru fits. `Kru` in code.'} searchQuery="kru" />);
    expect(html.match(/<mark/g)).toHaveLength(1);
  });

  it('marks exactly the matched characters after a letter whose lower case is longer', () => {
    const html = renderToStaticMarkup(<MessageMarkdown text="İstanbul has Kru (a+b)." searchQuery="KRU" />);
    expect(html).toMatch(/<mark[^>]*>Kru<\/mark>/);
    const special = renderToStaticMarkup(<MessageMarkdown text="Try (a+b) twice." searchQuery="(a+b)" />);
    expect(special).toMatch(/<mark[^>]*>\(a\+b\)<\/mark>/);
  });

  it('opens only files inside /work: decoded first, then normalized, relative to the file the link is in', () => {
    expect(workspaceReference('%2e%2e/%2e%2e/etc/passwd')).toBeUndefined();
    expect(workspaceReference('..%2F..%2Fetc%2Fpasswd', '/work/documents/a.md')).toBeUndefined();
    expect(workspaceReference('/etc/passwd')).toBeUndefined();
    expect(workspaceReference('../../../x', '/work/documents/a.md')).toBeUndefined();
    expect(workspaceReference('a%5cb')).toBeUndefined();
    expect(workspaceReference('%zz')).toBeUndefined();
    expect(workspaceReference('img/chart.png?raw=1#top', '/work/documents/a.md')).toBe('/work/documents/img/chart.png');
    expect(workspaceReference('../uploads/a b.png', '/work/documents/a.md')).toBe('/work/uploads/a b.png');
    expect(workspaceReference('./a%2Fb.md')).toBe('/work/a/b.md');
    expect(workspaceReference('/work/../work/files/x.md')).toBe('/work/files/x.md');
    expect(workspaceReference('/work')).toBeUndefined();
    expect(workspacePath('notes.md', '/work/documents/plan.md')).toBe('/work/documents/notes.md');

    const session = new Session(fakeTransport().transport);
    const html = renderToStaticMarkup(
      <AppContext value={{ session }}>
        <MarkdownContent
          basePath="/work/documents/plan.md"
          text="[ok](notes.md) [up](%2e%2e/%2e%2e/%2e%2e/etc/passwd) [abs](/etc/passwd)"
        />
      </AppContext>,
    );
    expect(html.match(/markdown-file-link/g)).toHaveLength(1);
    expect(html.match(/markdown-blocked-link/g)).toHaveLength(2);
  });
});
