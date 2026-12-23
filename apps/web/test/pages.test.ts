import { describe, expect, it } from 'vitest';
import { PAGES, pageById } from '@/components/pages.tsx';
import { layoutFor } from '@/lib/layout.ts';
import { hitTarget, initialNav, navigate } from '@/lib/navigation.ts';

describe('page registry', () => {
  it('has unique ids, chat first without a component, and every other page with one', () => {
    const ids = PAGES.map(page => page.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(['chat', 'ideas', 'goals', 'library']);
    expect(pageById('chat')).not.toHaveProperty('component');
    for (const page of PAGES.slice(1)) expect(typeof (page as { component?: unknown }).component).toBe('function');
    expect(pageById('library').label).toBe('Library');
  });
});

describe('layout slots', () => {
  it('puts the chat in Main with the conversation list in Side and the agent panel on the Chat page', () => {
    expect(layoutFor({ page: 'chat' })).toEqual({ main: 'chat', side: 'conversations', panel: true });
  });

  it('keeps the Library navigation open in Side on the Library, with no agent panel', () => {
    expect(layoutFor({ page: 'library' })).toEqual({ main: 'page', side: 'library', panel: false });
  });

  it('gives Goals the whole main area, with no Side and no agent panel', () => {
    expect(layoutFor({ page: 'goals' })).toEqual({ main: 'page', side: null, panel: false });
  });
});

describe('navigation', () => {
  it('switches pages, returns to chat when a conversation opens, and opens Library → System files at a file', () => {
    expect(initialNav).toEqual({ page: 'chat', section: 'documents', query: '' });
    const library = navigate(initialNav, { type: 'page', page: 'library' });
    expect(library.page).toBe('library');
    expect(navigate(library, { type: 'page', page: 'library' })).toBe(library);
    expect(navigate(library, { type: 'conversation' }).page).toBe('chat');
    expect(navigate(initialNav, { type: 'conversation' })).toBe(initialNav);
    const file = navigate(library, { type: 'file', path: 'memory/USER.md' });
    expect(file).toMatchObject({ page: 'library', section: 'files', file: 'memory/USER.md', fileSeq: 1 });
    // Opening the same file again is a new request.
    expect(
      navigate(navigate(file, { type: 'page', page: 'chat' }), { type: 'file', path: 'memory/USER.md' }),
    ).toMatchObject({ page: 'library', section: 'files', fileSeq: 2 });
  });

  it('keeps the Library section across pages, and picking a section or a file leaves the search', () => {
    const files = navigate(initialNav, { type: 'section', section: 'files' });
    expect(files).toMatchObject({ page: 'library', section: 'files' });
    expect(navigate(navigate(files, { type: 'page', page: 'chat' }), { type: 'page', page: 'library' }).section).toBe(
      'files',
    );
    const searching = navigate(files, { type: 'query', query: 'memory' });
    expect(searching.query).toBe('memory');
    expect(navigate(searching, { type: 'query', query: 'memory' })).toBe(searching);
    expect(navigate(searching, { type: 'section', section: 'documents' })).toMatchObject({
      section: 'documents',
      query: '',
    });
    expect(navigate(searching, { type: 'file', path: 'memory/NOW.md' }).query).toBe('');
  });

  it('opens an uploaded folder in Library → Folders, and leaves it for another section', () => {
    const folder = navigate(initialNav, { type: 'folder', path: 'uploads/letter' });
    expect(folder).toMatchObject({ page: 'library', section: 'folders', folder: 'uploads/letter' });
    expect(navigate(folder, { type: 'folder', path: undefined })).not.toHaveProperty('folder');
    expect(navigate(folder, { type: 'section', section: 'images' })).not.toHaveProperty('folder');
  });

  it('routes search hits to a conversation, a document or a system file', () => {
    expect(hitTarget({ kind: 'conversation', target: 'main', title: 'Main chat' })).toEqual({
      type: 'conversation',
      id: 'main',
    });
    expect(hitTarget({ kind: 'conversation', target: 't-1', title: 'Topic' })).toEqual({
      type: 'conversation',
      id: 't-1',
    });
    expect(hitTarget({ kind: 'doc', target: 'd-1', title: 'Document' })).toEqual({
      type: 'doc',
      docId: 'd-1',
      title: 'Document',
    });
    expect(hitTarget({ kind: 'memory', target: 'memory/NOW.md', title: 'NOW.md' })).toEqual({
      type: 'file',
      path: 'memory/NOW.md',
    });
  });
});
