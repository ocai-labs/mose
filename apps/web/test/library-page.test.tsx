import type { UploadListing } from '@mose/protocol';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { FileTile, SentFileCard } from '@/components/chat-view/file-chip.tsx';
import { DocList } from '@/components/library-page/documents.tsx';
import { LibraryPage } from '@/components/library-page/index.tsx';
import { LibraryNav } from '@/components/library-page/nav.tsx';
import { SidebarProvider } from '@/components/ui/sidebar';
import { type PageApi, PageContext } from '@/hooks/use-page.ts';
import { AppContext } from '@/lib/connection/context.ts';
import { Session } from '@/lib/connection/session.ts';
import type { LibrarySection } from '@/lib/navigation.ts';
import { type FakeSocket, fakeTransport, settle } from './helpers.tsx';

const at = '2026-12-01T10:00:00.000Z';
const upload = (path: string, kind: string, extra: Partial<UploadListing> = {}): UploadListing => ({
  path: `/work/uploads/2026-12-01/${path}`,
  name: path.replace(/^\d+-/, ''),
  kind,
  size: 2048,
  uploadedAt: at,
  conversation: 'main',
  ...extra,
});
const uploads = [
  upload('1-cat.png', 'png'),
  upload('2-report.pdf', 'pdf'),
  upload('3-letter', 'folder', {
    files: 2,
    members: [
      { path: 'main.tex', size: 10 },
      { path: 'sections/intro.tex', size: 20 },
    ],
  }),
  upload('4-gone.pdf', 'pdf', { deletedAt: at }),
];

const pageApi = (section: LibrarySection, extra: Partial<PageApi> = {}): PageApi => ({
  page: 'library',
  section,
  query: '',
  go() {},
  openSection() {},
  setQuery() {},
  openFile() {},
  openFolder() {},
  openDoc() {},
  openSearch() {},
  openSettings() {},
  ...extra,
});

function render(
  node: ReactNode,
  {
    section = 'documents',
    state = {},
    page = {},
  }: { section?: LibrarySection; state?: object; page?: Partial<PageApi> } = {},
) {
  const session = new Session(fakeTransport().transport);
  session.store.set(current => ({ ...current, link: 'open', ...state }));
  return renderToStaticMarkup(
    <AppContext value={{ session }}>
      <PageContext value={pageApi(section, page)}>
        <SidebarProvider>{node}</SidebarProvider>
      </PageContext>
    </AppContext>,
  );
}

describe('the Library page', () => {
  it('shows the empty state, not an error, in every section while the host has not built the Library', () => {
    for (const section of ['documents', 'images', 'folders', 'other', 'videos', 'audio'] as const) {
      const html = render(<LibraryPage compact={false} />, { section, state: { unavailable: { library: true } } });
      expect(html, section).toContain('Not connected yet');
      expect(html, section).not.toContain("Couldn't load this");
    }
    const search = render(<LibraryPage compact={false} />, {
      page: { query: 'cat' },
      state: { unavailable: { library: true, systemFiles: true } },
    });
    expect(search).toContain('Not connected yet');
  });

  it('shows the images kept from the last listing, each from its file URL', () => {
    const html = render(<LibraryPage compact={false} />, { section: 'images', state: { library: { uploads } } });
    expect(html).toContain('Images you attach to messages or upload here · 1 image');
    expect(html).toContain('src="/api/work/file?path=%2Fwork%2Fuploads%2F2026-12-01%2F1-cat.png"');
    expect(html).not.toContain('report.pdf');
  });

  it('opens an uploaded folder as a tree, folders first', () => {
    const html = render(<LibraryPage compact={false} />, {
      section: 'folders',
      state: { library: { uploads } },
      page: { folder: uploads[2]!.path },
    });
    expect(html).toContain('2 files · 2.0 KB');
    expect(html.indexOf('sections')).toBeLessThan(html.indexOf('main.tex'));
  });

  it('lists in its navigation only the categories that hold an upload, and System files', () => {
    const html = render(<LibraryNav />, { state: { library: { uploads } } });
    for (const label of ['Documents', 'Folders', 'Images', 'System files']) expect(html).toContain(label);
    for (const label of ['Other files', 'Videos', 'Audio']) expect(html).not.toContain(label);
  });

  it('lists matching documents, and says when none match', () => {
    const docs = [{ docId: '/work/documents/a.md', title: 'Garden plan', summary: '', updatedAt: at, size: 1 }];
    expect(render(<DocList docs={docs} filter="garden" compact={false} />)).toContain('(No summary)');
    expect(render(<DocList docs={docs} filter="kyoto" compact={false} />)).toContain('No documents match “kyoto”');
  });
});

describe('files in the chat', () => {
  it('cuts a long name before its extension on a composer tile', () => {
    const html = render(<FileTile name="quarterly-report.pdf" title="t" onRemove={() => {}} />);
    expect(html).toContain('quarterly-report</span><span class="shrink-0">.pdf');
    expect(html).toContain('aria-label="Remove quarterly-report.pdf"');
  });

  it('says a sent file was deleted from the Library, and opens nothing then', () => {
    const gone = uploads[3]!;
    const html = render(<SentFileCard name="gone.pdf" kind="pdf" path={gone.path} />, {
      state: { library: { uploads } },
    });
    expect(html).toContain('File deleted');
    expect(html).not.toContain('<button');
    const kept = render(<SentFileCard name="report.pdf" kind="pdf" path={uploads[1]!.path} />, {
      state: { library: { uploads } },
    });
    expect(kept).toContain('<button');
    expect(kept).toContain('PDF');
  });
});

describe('the Library requests', () => {
  async function openSession() {
    const { transport, sockets } = fakeTransport({ retryMs: 5 });
    const session = new Session(transport);
    session.start();
    await settle();
    const socket = sockets[0]!;
    socket.open();
    return { session, socket };
  }
  const last = (socket: FakeSocket) => socket.sent.at(-1) as { t: string; requestId: string };

  it('uploads files, keeps the whole list it answers with, and gives back the uploads it made', async () => {
    const { session, socket } = await openSession();
    const added = session.domains.library.addUploads([{ name: 'a.txt', data: 'eA==' }]);
    expect(last(socket)).toMatchObject({ t: 'uploads.add', files: [{ name: 'a.txt', data: 'eA==' }] });
    socket.receive({ t: 'uploads.listing', requestId: last(socket).requestId, uploads, added: [uploads[1]!.path] });
    expect(await added).toEqual([uploads[1]]);
    expect(session.store.get().library.uploads).toEqual(uploads);

    const deleted = session.domains.library.deleteUpload(uploads[1]!.path);
    expect(last(socket)).toMatchObject({ t: 'uploads.delete', path: uploads[1]!.path });
    const after = uploads.map(entry => (entry === uploads[1] ? { ...entry, deletedAt: at } : entry));
    socket.receive({ t: 'uploads.listing', requestId: last(socket).requestId, uploads: after });
    await deleted;
    expect(session.store.get().library.uploads?.[1]?.deletedAt).toBe(at);
  });

  it('lists the documents, and marks the Library when the host has not built it', async () => {
    const { session, socket } = await openSession();
    const docs = session.domains.library.listDocs();
    socket.receive({ t: 'error', code: 'unavailable', message: 'x', requestId: last(socket).requestId });
    await expect(docs).rejects.toThrow();
    expect(session.store.get().unavailable).toEqual({ library: true });
    expect(session.store.get().failure).toBeNull();
  });
});
