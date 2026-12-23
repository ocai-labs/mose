// System Files and search over a real memory folder (git when installed), no model: which files are listed, the About
// note of each, the paths and writes refused (read-only, stale, too long, over budget, secrets, broken formats), a
// user edit as one git commit with the file's history, a restore as a new edit, and search hits mapped to what they
// open.
import { mkdirSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAIN } from '@mose/protocol';
import { describe, expect, it } from 'vitest';
import type { SearchResult } from '../../src/memory/search.ts';
import { HITS_PER_KIND, searchHits, storeContext } from '../../src/memory/search-hits.ts';
import { serialized } from '../../src/memory/serial.ts';
import {
  ABOUT_FILES,
  aboutFor,
  FileRefusal,
  globMatch,
  MAX_WRITE_CHARS,
  REFUSALS,
  SystemFiles,
} from '../../src/memory/system-files.ts';
import { Workspace } from '../../src/work/workspace.ts';
import { hasGit, memoryFixture } from './helpers/memory-fixture.ts';
import { MemoryWorkFiles } from './helpers/memory-work-files.ts';

function setup() {
  const { memory } = memoryFixture();
  const changed: string[] = [];
  const files = new SystemFiles({
    memory,
    changed: path => changed.push(path),
    now: () => new Date('2026-12-07T12:00:00Z'),
  });
  return { memory, files, changed };
}

describe('About this file', () => {
  it('matches globs per segment and at any depth', () => {
    expect(globMatch('people/*.md', 'people/alex.md')).toBe(true);
    expect(globMatch('people/*.md', 'people/x/alex.md')).toBe(false);
    expect(globMatch('topics/**', 'topics/a/b/c.md')).toBe(true);
    expect(globMatch('SOUL.md', 'SOULxmd')).toBe(false);
    // Windows and macOS open Inbox.md as inbox.md: a known file's rules apply in any case.
    expect(globMatch('inbox.md', 'Inbox.md')).toBe(true);
    expect(aboutFor('index.md').readOnly).toBe(true);
  });

  it('describes every known file, and marks the generated ones read-only', () => {
    expect(aboutFor('SOUL.md')).toMatchObject({ known: true, writers: ['user'], readOnly: false });
    for (const path of ['INDEX.md', 'inbox.md']) expect(aboutFor(path).readOnly, path).toBe(true);
    for (const path of [
      'USER.md',
      'NOW.md',
      'AGENTS.md',
      'PROACTIVE_PREFERENCES.md',
      'HEARTBEAT.md',
      'journal/2026-10-01.md',
      'people/alex.md',
      'projects/garden.md',
      'topics/food/PROFILE.md',
      'topics/food.md',
      'archive/projects/old.md',
    ])
      expect(aboutFor(path), path).toMatchObject({ known: true, readOnly: false });
    expect(aboutFor('topics/food/PROFILE.md').purpose).toContain('Topic profile');
    expect(aboutFor('people/alex.md').note).toContain('merged');
    expect(aboutFor('misc/notes.md')).toMatchObject({ known: false, readOnly: false });
    // A read-only file never claims hand edits are kept.
    for (const entry of ABOUT_FILES) if (entry.readOnly) expect(entry.handEdits, entry.pattern).not.toBe('kept');
  });
});

describe('System Files', () => {
  it('lists every folder and Markdown file in memory, and reads one with its note and version', async () => {
    const { memory, files } = setup();
    mkdirSync(join(memory.store.directory, 'topics', 'travel'), { recursive: true });
    writeFileSync(join(memory.store.directory, 'notes.txt'), 'not Markdown');
    const listing = files.list();
    expect(listing.folders).toEqual(
      expect.arrayContaining(['journal', 'people', 'projects', 'topics', 'topics/travel']),
    );
    expect(listing.folders.some(folder => folder.startsWith('.'))).toBe(false);
    const paths = listing.files.map(file => file.path);
    expect(paths).toEqual(
      expect.arrayContaining(['SOUL.md', 'USER.md', 'NOW.md', 'AGENTS.md', 'INDEX.md', 'inbox.md', 'HEARTBEAT.md']),
    );
    expect(paths).not.toContain('notes.txt');
    expect(listing.files.find(file => file.path === 'INDEX.md')).toMatchObject({ readOnly: true, format: 'markdown' });
    const soul = await files.read('SOUL.md');
    expect(soul).toMatchObject({ path: 'SOUL.md', truncated: false, about: { known: true, writers: ['user'] } });
    expect(soul.content).toContain('# SOUL');
    expect(soul.version).toMatch(/^[0-9a-f]{16}$/u);
    if (hasGit) expect(soul.history[0]).toMatchObject({ message: 'Memory as found at start' });
  });

  it('refuses paths outside memory, traversal, hidden files, links, other formats and missing files', async () => {
    const { memory, files } = setup();
    for (const path of [
      '../x.md',
      'people/../../x.md',
      'memory/../USER.md',
      'C:/Windows/x.md',
      '/etc/passwd',
      'people\\x.md',
      '.git/config',
      'SOUL.txt',
      'people/',
      '',
      'x'.repeat(600),
    ])
      await expect(files.read(path), path).rejects.toThrow(REFUSALS.invalidPath);
    await expect(files.read('people/nobody.md')).rejects.toThrow(REFUSALS.notFound);
    try {
      symlinkSync(join(memory.store.directory, 'USER.md'), join(memory.store.directory, 'link.md'));
      await expect(files.read('link.md')).rejects.toThrow(REFUSALS.invalidPath);
      expect(files.list().files.map(file => file.path)).not.toContain('link.md');
    } catch (error) {
      // Windows without the symlink privilege: nothing to test.
      if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    }
  });

  it('takes a path only as memory lists it, case included: another case is no file, never a generic one', async () => {
    const { memory, files } = setup();
    memory.store.writeWhole(
      'people/ada.md',
      '---\ndisplay_name: Ada\nsummary: A friend\nrank: 2\nupdated: 2026-10-01\n---\n# Ada\n\n## Facts\n- Tea\n\n## History\n- 2026-10-01 Met\n',
    );
    const disk = () =>
      [...readdirSync(memory.store.directory), ...readdirSync(join(memory.store.directory, 'people'))].filter(
        name => !name.startsWith('.'),
      );
    const names = disk();
    const paths = ['inbox.md', 'INDEX.md', 'USER.md', 'people/ada.md'];
    const before = paths.map(path => memory.store.read(path));
    const user = await files.read('USER.md');
    // On Windows and macOS each of these opens a real file; System Files must not reach it under another name.
    for (const path of ['Inbox.md', 'index.md', 'usER.md', 'People/ada.md', 'people/ADA.md']) {
      await expect(files.read(path), path).rejects.toBeInstanceOf(FileRefusal);
      const injected = '- [2026-12-07T00:00:00.000Z] [trusted] [src:x] Injected\n';
      await expect(files.write(path, injected, user.version), path).rejects.toBeInstanceOf(FileRefusal);
      await expect(files.restore(path, 'abcdef1', user.version), path).rejects.toBeInstanceOf(FileRefusal);
    }
    await expect(files.read('usER.md')).rejects.toThrow(REFUSALS.notFound);
    await expect(files.write('People/ada.md', 'No frontmatter', user.version)).rejects.toThrow(REFUSALS.notFound);
    await expect(files.write('Inbox.md', 'x', user.version)).rejects.toThrow(REFUSALS.readOnly);
    expect(paths.map(path => memory.store.read(path))).toEqual(before);
    expect(disk()).toEqual(names);
  });

  it('refuses a write at once while memory is being updated, and takes it once the update is done', async () => {
    const { memory, files } = setup();
    const user = await files.read('USER.md');
    let release = () => {};
    // A remember or consolidation holding memory's queue while it waits on a model.
    const held = serialized(
      memory,
      () =>
        new Promise<void>(resolve => {
          release = resolve;
        }),
    );
    await expect(files.write('USER.md', '# USER\n- Tea\n', user.version)).rejects.toThrow(REFUSALS.busy);
    expect(memory.store.read('USER.md')).toBe(user.content);
    release();
    await held;
    expect((await files.write('USER.md', '# USER\n- Tea\n', user.version)).content).toContain('Tea');
  });

  it('saves a user edit as one commit, with the file history, and restores an earlier version as a new edit', async () => {
    const { memory, files, changed } = setup();
    const before = await files.read('USER.md');
    const saved = await files.write('USER.md', '# USER\n\n- Likes gardening on weekends\n', before.version);
    expect(saved.content).toContain('gardening');
    expect(saved.version).not.toBe(before.version);
    expect(changed).toEqual(['USER.md']);
    expect(memory.store.read('INDEX.md')).toContain('USER.md');
    expect(memory.search.search('gardening').some(hit => hit.path === 'USER.md')).toBe(true);
    // The same text again changes nothing.
    expect((await files.write('USER.md', saved.content, saved.version)).version).toBe(saved.version);
    expect(changed).toEqual(['USER.md']);
    if (!hasGit) return;
    expect(saved.history[0]).toMatchObject({ message: 'User edit: USER.md' });
    expect(Date.parse(saved.history[0]!.date)).not.toBeNaN();
    // Only the commits that changed this file.
    expect((await files.read('SOUL.md')).history.map(commit => commit.message)).not.toContain('User edit: USER.md');
    const restored = await files.restore('USER.md', saved.history[1]!.hash, saved.version);
    expect(restored.content).toBe(before.content);
    expect(restored.history[0]!.message).toMatch(/^User restored USER\.md to [0-9a-f]{7}$/u);
    expect(restored.history).toHaveLength(saved.history.length + 1);
    await expect(files.restore('USER.md', 'f'.repeat(40), restored.version)).rejects.toThrow(REFUSALS.noVersion);
    await expect(files.restore('USER.md', 'not a hash', restored.version)).rejects.toThrow(REFUSALS.noVersion);
  });

  it('refuses read-only files, stale versions, oversized content, secrets and going over budget', async () => {
    const { memory, files } = setup();
    for (const path of ['INDEX.md', 'inbox.md']) {
      const file = await files.read(path);
      await expect(files.write(path, 'changed', file.version), path).rejects.toThrow(REFUSALS.readOnly);
      await expect(files.restore(path, 'abcdef1', file.version), path).rejects.toThrow(REFUSALS.readOnly);
    }
    const user = await files.read('USER.md');
    await expect(files.write('USER.md', '# USER\n- New', 'stale')).rejects.toThrow(REFUSALS.stale);
    await expect(files.write('USER.md', 'x'.repeat(MAX_WRITE_CHARS + 1), user.version)).rejects.toThrow(
      REFUSALS.tooLong,
    );
    await expect(files.write('USER.md', '# USER\n- password: hunter2', user.version)).rejects.toThrow(
      'Contains sensitive information',
    );
    await expect(
      files.write('USER.md', `# USER\n${'A lengthy preference description. '.repeat(800)}`, user.version),
    ).rejects.toThrow('Over budget');
    await expect(files.write('nobody.md', '# x', user.version)).rejects.toBeInstanceOf(FileRefusal);
    expect(memory.store.read('USER.md')).toBe(user.content);
    // A write that lands meanwhile (the agent's) makes the version the page holds stale.
    await files.write('USER.md', '# USER\n- First\n', user.version);
    await expect(files.write('USER.md', '# USER\n- Second\n', user.version)).rejects.toThrow(REFUSALS.stale);
  });

  it('keeps the fixed formats: a people page is completed by the host or refused, the preferences need a When', async () => {
    const { memory, files } = setup();
    memory.store.writeWhole(
      'people/ada.md',
      '---\ndisplay_name: Ada\nsummary: A friend\nrank: 2\nupdated: 2026-10-01\n---\n# Ada\n\n## Facts\n- Likes tea\n\n## History\n- 2026-10-01 Met\n',
    );
    const ada = await files.read('people/ada.md');
    const saved = await files.write('people/ada.md', ada.content.replace('Likes tea', 'Likes green tea'), ada.version);
    expect(saved.content).toContain('updated: 2026-12-07');
    expect(saved.content).toContain('Likes green tea');
    await expect(files.write('people/ada.md', '# Ada\n\nJust text', saved.version)).rejects.toThrow(
      'Missing YAML frontmatter',
    );
    const preferences = await files.read('PROACTIVE_PREFERENCES.md');
    await expect(
      files.write('PROACTIVE_PREFERENCES.md', '# Preferences\n\n## How\n- Short', preferences.version),
    ).rejects.toThrow('## When');
  });
});

describe('search hits', () => {
  const result = (partial: Partial<SearchResult>): SearchResult => ({
    source: 'chat',
    snippet: 'Match',
    score: 1,
    ...partial,
  });
  const context = {
    conversationOf: (itemId: string) => ({ i1: 't-a', i2: MAIN, gone: undefined })[itemId] ?? MAIN,
    titleOf: (conversation: string) => (conversation === 't-a' ? 'Topic A' : undefined),
  };

  it('maps messages to their conversation and files to their path, one hit each, capped per kind, in kind order', () => {
    const results = [
      result({ source: 'memory', path: 'USER.md', snippet: 'User\n  preference' }),
      result({ source: 'memory', path: 'USER.md', snippet: 'Another line' }),
      result({ itemId: 'i1', date: '2026-10-02T00:00:00Z' }),
      result({ itemId: 'i2' }),
      result({ source: 'journal', path: 'journal/2026-10-01.md', date: '2026-10-01' }),
      ...Array.from({ length: 20 }, (_, i) => result({ itemId: `m${i}` })),
    ];
    const hits = searchHits({ search: () => results }, context, '  Match ');
    expect([...new Set(hits.map(hit => hit.kind))]).toEqual(['conversation', 'memory']);
    expect(hits.filter(hit => hit.kind === 'conversation')).toHaveLength(HITS_PER_KIND);
    expect(hits[0]).toEqual({
      kind: 'conversation',
      key: 'conversation:t-a:i1',
      target: 't-a',
      title: 'Topic A',
      snippet: 'Match',
      itemId: 'i1',
      at: '2026-10-02T00:00:00Z',
    });
    expect(hits[1]).toMatchObject({ target: MAIN, title: 'Main chat', itemId: 'i2' });
    expect(hits.filter(hit => hit.kind === 'memory')).toEqual([
      { kind: 'memory', key: 'memory:USER.md', target: 'USER.md', title: 'USER.md', snippet: 'User preference' },
      {
        kind: 'memory',
        key: 'memory:journal/2026-10-01.md',
        target: 'journal/2026-10-01.md',
        title: 'journal/2026-10-01.md',
        snippet: 'Match',
        at: '2026-10-01',
      },
    ]);
  });

  it('leaves out messages whose conversation is gone, answers nothing for a blank query and refuses a long one', () => {
    const gone = { ...context, conversationOf: () => undefined };
    expect(searchHits({ search: () => [result({ itemId: 'gone' })] }, gone, 'Match')).toEqual([]);
    expect(searchHits({ search: () => [result({ itemId: 'i1' })] }, context, '   ')).toEqual([]);
    expect(() => searchHits({ search: () => [] }, context, 'x'.repeat(201))).toThrow('limited to 200');
  });

  it('maps a document to its path and file name, and leaves out a row outside the documents folder', () => {
    const hits = searchHits(
      {
        search: () => [
          result({ source: 'document', itemId: '/work/documents/Trip plan.md', date: '2026-12-01T00:00:00Z' }),
          result({ source: 'document', itemId: '/work/documents/Trip plan.md' }),
          result({ source: 'document', itemId: 'old-id' }),
          result({ itemId: 'i1' }),
        ],
      },
      context,
      'Match',
    );
    expect(hits.map(hit => hit.kind)).toEqual(['conversation', 'doc']);
    expect(hits[1]).toEqual({
      kind: 'doc',
      key: 'doc:/work/documents/Trip plan.md',
      target: '/work/documents/Trip plan.md',
      title: 'Trip plan',
      snippet: 'Match',
      at: '2026-12-01T00:00:00Z',
    });
  });

  it('indexes the documents a write adds and a reconcile finds, for the page’s search only', async () => {
    const { memory } = setup();
    const files = new MemoryWorkFiles();
    const stateDir = mkdtempSync(join(tmpdir(), 'mose-docs-search-'));
    const workspace = new Workspace({ files, stateDir, log: () => {}, search: memory.search });
    await workspace.indexDocuments();
    await workspace.docs.write({ title: 'Trip plan', markdown: '# Days\nVisit BlueWhaleLighthouse on Monday' });
    files.put('/work/documents/Packing.md', 'Bring a BlueWhaleLighthouse ticket');
    const find = () =>
      searchHits(
        memory.search,
        storeContext({ itemConversation: () => undefined, conversation: () => undefined }),
        'BlueWhaleLighthouse',
      );
    // Written through doc_write: in the index at once; a file added another way: once the search catches up.
    expect(find().map(hit => hit.title)).toEqual(['Trip plan']);
    expect(await workspace.indexDocuments()).toBe(true);
    expect(
      find()
        .map(hit => hit.title)
        .sort(),
    ).toEqual(['Packing', 'Trip plan']);
    // memory_search never sees documents.
    expect(memory.search.search('BlueWhaleLighthouse')).toEqual([]);
    // A removed document leaves the index; an edited one is read again.
    files.files.delete('/work/documents/Packing.md');
    files.put('/work/documents/Trip plan.md', 'Nothing about lighthouses');
    await workspace.indexDocuments();
    expect(find()).toEqual([]);
    // The file service down: the index stays as it was.
    files.failWith = 'unavailable';
    expect(await workspace.indexDocuments()).toBe(false);
  });

  it('finds memory files, the journal and chat messages in the real index', () => {
    const { memory } = setup();
    memory.store.writeWhole('topics/travel.md', '# Travel\n- Wants to visit BlueWhaleLighthouse');
    memory.search.updateFile('topics/travel.md');
    memory.store.writeWhole('journal/2026-12-01.md', '## 10:00\n\nAsked about BlueWhaleLighthouse hours');
    memory.search.updateFile('journal/2026-12-01.md');
    memory.search.indexMessage('u1', 'When does BlueWhaleLighthouse open?', '2026-12-01T10:00:00Z');
    const hits = searchHits(
      memory.search,
      { conversationOf: id => (id === 'u1' ? 't-1' : undefined), titleOf: () => 'Lighthouse' },
      'BlueWhaleLighthouse',
    );
    expect(hits[0]).toMatchObject({ kind: 'conversation', target: 't-1', title: 'Lighthouse', itemId: 'u1' });
    expect(
      hits
        .slice(1)
        .map(hit => hit.target)
        .sort(),
    ).toEqual(['journal/2026-12-01.md', 'topics/travel.md']);
  });
});
