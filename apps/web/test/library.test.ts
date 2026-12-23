import type { ChatItem, DocListing, UploadListing } from '@mose/protocol';
import { describe, expect, it } from 'vitest';
import {
  docEntry,
  filterDocs,
  filterFiles,
  filterUploads,
  folderTree,
  hasImages,
  imageUploads,
  sortEntries,
  uploadCategories,
  uploadCategory,
  uploadEntry,
  uploadsIn,
  uploadsSignal,
  workFileUrl,
} from '@/lib/library.ts';
import { initialNav, navigate } from '@/lib/navigation.ts';

const doc = (docId: string, title: string, summary: string, updatedAt: string): DocListing => ({
  docId,
  title,
  summary,
  updatedAt,
  size: 10,
});

describe('library helpers', () => {
  it('filters by every word in title or summary, newest first', () => {
    const docs = [
      doc('a', 'Garden plan', 'Plant tomatoes in spring', '2026-10-01T00:00:00Z'),
      doc('b', 'Reading list', 'Books for autumn', '2026-10-03T00:00:00Z'),
      doc('c', 'Garden budget', 'Tools and seeds', '2026-10-02T00:00:00Z'),
    ];
    expect(filterDocs(docs, '').map(entry => entry.docId)).toEqual(['b', 'c', 'a']);
    expect(filterDocs(docs, 'Garden').map(entry => entry.docId)).toEqual(['c', 'a']);
    expect(filterDocs(docs, 'Garden tomatoes').map(entry => entry.docId)).toEqual(['a']);
    expect(filterDocs(docs, 'AUTUMN').map(entry => entry.docId)).toEqual(['b']);
  });
});

describe('Library images', () => {
  const upload = (path: string, kind: string, uploadedAt: string, name = path.split('/').pop()!): UploadListing => ({
    path,
    name,
    kind,
    uploadedAt,
    conversation: 'main',
  });
  const uploads = [
    upload('/work/uploads/a-plan.pdf', 'pdf', '2026-11-03T00:00:00Z'),
    upload('/work/uploads/b-cat.png', 'png', '2026-11-01T00:00:00Z', 'Cat on sofa.png'),
    upload('/work/uploads/c-dog.jpeg', 'jpeg', '2026-11-02T00:00:00Z', 'Dog.jpg'),
    upload('/work/uploads/d-cat.webp', 'webp', '2026-11-02T00:00:00Z', 'Cat at night.webp'),
    upload('/work/uploads/e-anim.gif', 'gif', '2026-10-30T00:00:00Z'),
    upload('/work/uploads/f-clip.mp4', 'mp4', '2026-11-04T00:00:00Z'),
  ];

  it('keeps only image kinds, newest first (path breaks a tie)', () => {
    expect(imageUploads(uploads).map(entry => entry.path)).toEqual([
      '/work/uploads/c-dog.jpeg',
      '/work/uploads/d-cat.webp',
      '/work/uploads/b-cat.png',
      '/work/uploads/e-anim.gif',
    ]);
    expect(imageUploads([])).toEqual([]);
  });

  it('shows Media → Images only when an image upload exists', () => {
    expect(hasImages(undefined)).toBe(false);
    expect(hasImages([])).toBe(false);
    expect(hasImages([uploads[0]!, uploads[5]!])).toBe(false);
    expect(hasImages(uploads)).toBe(true);
  });

  it('matches every word of the query in the name, case-insensitively', () => {
    const images = imageUploads(uploads);
    expect(filterUploads(images, 'CAT').map(entry => entry.name)).toEqual(['Cat at night.webp', 'Cat on sofa.png']);
    expect(filterUploads(images, 'cat sofa').map(entry => entry.name)).toEqual(['Cat on sofa.png']);
    expect(filterUploads(images, 'horse')).toEqual([]);
  });

  it('builds the file URL with the path encoded exactly once', () => {
    expect(workFileUrl('/work/uploads/a b.png')).toBe('/api/work/file?path=%2Fwork%2Fuploads%2Fa%20b.png');
    expect(workFileUrl('/work/uploads/100%.png')).toBe('/api/work/file?path=%2Fwork%2Fuploads%2F100%25.png');
    expect(workFileUrl('/work/uploads/a#b?c=d&e.png')).toBe(
      '/api/work/file?path=%2Fwork%2Fuploads%2Fa%23b%3Fc%3Dd%26e.png',
    );
    expect(workFileUrl('/work/uploads/café \u{1F431}.png')).toBe(
      '/api/work/file?path=%2Fwork%2Fuploads%2Fcaf%C3%A9%20%F0%9F%90%B1.png',
    );
    // What the host decodes is the path itself.
    const url = new URL(workFileUrl('/work/uploads/a b%#?.png'), 'http://localhost');
    expect(url.searchParams.get('path')).toBe('/work/uploads/a b%#?.png');
    expect([...url.searchParams.keys()]).toEqual(['path']);
  });

  it('changes its refresh signal when a message with images arrives or gets its saved paths', () => {
    const text: ChatItem = { id: 'u1', kind: 'user', text: 'hello', at: '2026-12-01T10:00:00Z' };
    const picture: ChatItem = { ...text, id: 'u2', text: '', images: [{ thumb: 'data:image/png;base64,AA' }] };
    const saved: ChatItem = {
      ...picture,
      images: [{ thumb: 'data:image/png;base64,AA', path: '/work/uploads/x.png' }],
    };
    const other: ChatItem = { ...picture, id: 'u3' };
    const agent: ChatItem = { id: 'a1', kind: 'agent', text: 'ok', done: true };
    expect(uploadsSignal({ main: { items: [text, agent] } })).toBe('');
    const before = uploadsSignal({ main: { items: [text, picture] } });
    expect(before).not.toBe('');
    expect(uploadsSignal({ main: { items: [text, picture, agent] } })).toBe(before);
    expect(uploadsSignal({ main: { items: [text, saved] } })).not.toBe(before);
    expect(uploadsSignal({ main: { items: [picture] }, t1: { items: [other] } })).not.toBe(before);
  });
});

describe('system files in the Library search', () => {
  it('matches every word in the path, case-insensitively, in path order', () => {
    const files = [{ path: 'memory/people/Ada.md' }, { path: 'MEMORY.md' }, { path: 'config/settings.json' }];
    expect(filterFiles(files, 'memory').map(file => file.path)).toEqual(['MEMORY.md', 'memory/people/Ada.md']);
    expect(filterFiles(files, 'memory ada').map(file => file.path)).toEqual(['memory/people/Ada.md']);
    expect(filterFiles(files, 'nothing')).toEqual([]);
  });
});

describe('Library categories, lists and folders', () => {
  const at = (day: number) => `2026-12-0${day}T10:00:00.000Z`;
  const upload = (path: string, kind: string, day: number, extra: Partial<UploadListing> = {}): UploadListing => ({
    path: `/work/uploads/2026-12-0${day}/${path}`,
    name: path.replace(/^[0-9a-f]+-/, ''),
    kind,
    size: day * 100,
    uploadedAt: at(day),
    conversation: 'main',
    ...extra,
  });
  const uploads = [
    upload('1-letter.tex', 'text', 1),
    upload('2-report.pdf', 'pdf', 2),
    upload('3-letter', 'folder', 3, { files: 2, members: [{ path: 'main.tex', size: 4 }] }),
    upload('4-tool.exe', 'file', 4),
    upload('5-clip.MP4', 'file', 5),
    upload('6-voice.m4a', 'file', 6),
    upload('7-cat.png', 'png', 7),
    upload('8-gone.pdf', 'pdf', 8, { deletedAt: at(9) }),
  ];

  it('puts each upload in its category by kind, then video and audio by the extension in the box', () => {
    expect(uploads.map(uploadCategory)).toEqual([
      'documents',
      'documents',
      'folders',
      'other',
      'videos',
      'audio',
      'images',
      'documents',
    ]);
    // A rename does not move a file: the path decides.
    expect(uploadCategory({ ...uploads[4]!, name: 'clip.txt' } as UploadListing)).toBe('videos');
    expect([...uploadCategories(uploads)].sort()).toEqual([
      'audio',
      'documents',
      'folders',
      'images',
      'other',
      'videos',
    ]);
    expect(uploadsIn(uploads, 'documents').map(entry => entry.name)).toEqual(['report.pdf', 'letter.tex']);
    expect(filterUploads(uploads, 'gone')).toEqual([]);
    expect(uploadCategories([uploads[7]!]).size).toBe(0);
  });

  it('labels and sorts agent documents and uploads together', () => {
    const entries = [
      docEntry(doc('/work/documents/b.md', 'Budget', 's', at(3))),
      ...uploadsIn(uploads, 'documents').map(uploadEntry),
    ];
    expect(entries.map(entry => entry.type)).toEqual(['Document', 'PDF', 'TEX file']);
    expect(sortEntries(entries, 'modified').map(entry => entry.name)).toEqual(['Budget', 'report.pdf', 'letter.tex']);
    expect(sortEntries(entries, 'name').map(entry => entry.name)).toEqual(['Budget', 'letter.tex', 'report.pdf']);
    expect(sortEntries(entries, 'size').map(entry => entry.name)).toEqual(['report.pdf', 'letter.tex', 'Budget']);
    expect(sortEntries(entries, 'type').map(entry => entry.type)).toEqual(['Document', 'PDF', 'TEX file']);
    expect(uploadEntry(uploads[2]!).type).toBe('Folder · 2 files');
    expect(uploadEntry(uploads[6]!).type).toBe('PNG image');
  });

  it('shows a folder as a tree: subfolders first, then files, A to Z', () => {
    const tree = folderTree([
      { path: 'main.tex', size: 1 },
      { path: 'sections/b.tex', size: 2 },
      { path: 'sections/a.tex', size: 3 },
      { path: 'figures/logo.png', size: 4 },
      { path: 'Abstract.tex', size: 5 },
    ]);
    expect(tree.map(node => node.name)).toEqual(['figures', 'sections', 'Abstract.tex', 'main.tex']);
    expect(tree[1]!.children!.map(node => [node.path, node.size])).toEqual([
      ['sections/a.tex', 3],
      ['sections/b.tex', 2],
    ]);
  });

  it('opens a folder in Library → Folders, and leaves it when another section is picked', () => {
    const open = navigate(initialNav, { type: 'folder', path: '/work/uploads/2026-12-03/1-letter' });
    expect(open).toMatchObject({ page: 'library', section: 'folders', folder: '/work/uploads/2026-12-03/1-letter' });
    expect(navigate(open, { type: 'folder', path: undefined }).folder).toBeUndefined();
    expect(navigate(open, { type: 'section', section: 'documents' }).folder).toBeUndefined();
  });
});
