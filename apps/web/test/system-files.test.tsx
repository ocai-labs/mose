import type { FileAbout, SystemFileContent, SystemFileEntry } from '@mose/protocol';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { AboutNote } from '@/components/system-files-page/file-view.tsx';
import { Session } from '@/lib/connection/session.ts';
import { setLocale } from '@/lib/i18n.ts';
import {
  aboutLines,
  ancestors,
  buildTree,
  EMPTY_EDITOR,
  editorReducer,
  fileErrorText,
  formatSize,
  isStaleRefusal,
  prettyJson,
  splitFrontmatter,
} from '@/lib/system-files.ts';
import { type FakeSocket, fakeTransport, settle } from './helpers.tsx';

afterEach(() => setLocale('en'));

const entry = (path: string, format: SystemFileEntry['format'] = 'markdown'): SystemFileEntry => ({
  path,
  format,
  size: 10,
  modifiedAt: '2026-10-01T00:00:00Z',
  readOnly: false,
});

describe('system files helpers', () => {
  it('builds a tree with empty folders, folders before files, sorted', () => {
    const tree = buildTree(
      ['people', 'journal', 'topics/food'],
      [
        entry('USER.md'),
        entry('SOUL.md'),
        entry('journal/2026-10-01.md'),
        entry('topics/food/PROFILE.md'),
        entry('notes.json', 'json'),
      ],
    );
    expect(tree.map(node => [node.kind, node.name])).toEqual([
      ['folder', 'journal'],
      ['folder', 'people'],
      ['folder', 'topics'],
      ['file', 'notes.json'],
      ['file', 'SOUL.md'],
      ['file', 'USER.md'],
    ]);
    const people = tree[1]!;
    expect(people.kind === 'folder' && people.children).toEqual([]);
    const topics = tree[2]!;
    expect(topics.kind === 'folder' && topics.children[0]?.path).toBe('topics/food');
  });

  it('lists the folders to open for a path, formats sizes and JSON', () => {
    expect(ancestors('people/work/alex.md')).toEqual(['people', 'people/work']);
    expect(ancestors('USER.md')).toEqual([]);
    expect(formatSize(512)).toBe('512 B');
    expect(formatSize(2048)).toBe('2.0 KB');
    expect(prettyJson('{"a":1}')).toBe('{\n  "a": 1\n}');
    expect(prettyJson('not json')).toBe('not json');
    expect(splitFrontmatter('---\ndisplay_name: A\nrank: 2\n---\n\n## Facts\n- x')).toEqual({
      frontmatter: 'display_name: A\nrank: 2',
      body: '\n## Facts\n- x',
    });
    expect(splitFrontmatter('# Title\n---\n')).toEqual({ body: '# Title\n---\n' });
  });

  it('words the About note: purpose, writers, hand edits, read-only, note', () => {
    const index: FileAbout = {
      purpose: 'Memory index.',
      writers: ['system'],
      handEdits: 'overwritten',
      readOnly: true,
      note: 'Generated automatically',
      known: true,
    };
    expect(aboutLines(index)).toEqual({
      purpose: 'Memory index.',
      meta: 'Written by: System generated · Manual edits are overwritten · Read-only',
      note: 'Generated automatically',
    });
    const user: FileAbout = {
      purpose: 'About you.',
      writers: ['user', 'agent'],
      handEdits: 'kept',
      readOnly: false,
      known: true,
    };
    expect(aboutLines(user)).toEqual({
      purpose: 'About you.',
      meta: 'Written by: User, Agent · Manual edits are kept',
    });
    expect(aboutLines({ ...user, handEdits: 'readOnly', readOnly: true }).meta).toBe(
      'Written by: User, Agent · Read-only',
    );
  });

  it("shows the host's notes and refusals in the page's language, unknown ones as written", () => {
    setLocale('zh');
    const soul: FileAbout = {
      purpose: 'Something new from a newer host.',
      writers: ['user'],
      handEdits: 'kept',
      readOnly: false,
      note: 'This file belongs to you; the agent changes only its Name line, when you rename it.',
      known: true,
    };
    expect(aboutLines(soul)).toEqual({
      purpose: 'Something new from a newer host.',
      meta: '写入者：用户 · 手动修改会保留',
      note: '这个文件归你所有，agent 只在你给它改名时改 Name 这一行。',
    });
    expect(fileErrorText('This file has changed. Reopen it before editing.')).toBe(
      '这个文件已经改过了。请重新打开再编辑。',
    );
    expect(fileErrorText('A file is limited to 100000 characters.')).toBe('文件最多 100000 个字符。');
    expect(fileErrorText('Over budget (1600/1500 tokens)')).toBe('Over budget (1600/1500 tokens)');
    expect(fileErrorText('Memory is being updated; try again in a moment.')).toBe('记忆正在更新，请稍后再试。');
  });

  it('keeps the version a draft started from, and after a stale refusal reloads with the draft kept to copy', () => {
    const opened = { content: '# USER\n', version: 'v1' };
    let editor = editorReducer(EMPTY_EDITOR, { type: 'edit', file: opened });
    editor = editorReducer(editor, { type: 'change', text: '# USER\n- Tea\n' });
    // The file read again meanwhile (offline and back, Refresh) does not move the draft's version: Save sends v1.
    expect(editor.draft).toEqual({ text: '# USER\n- Tea\n', version: 'v1' });
    expect(isStaleRefusal('This file has changed. Reopen it before editing.')).toBe(true);
    expect(isStaleRefusal('This file is read-only.')).toBe(false);
    editor = editorReducer(editor, { type: 'stale' });
    expect(editor).toMatchObject({ stale: true, draft: { text: '# USER\n- Tea\n' } });
    editor = editorReducer(editor, { type: 'reload' });
    expect(editor).toEqual({ draft: undefined, stale: false, kept: '# USER\n- Tea\n' });
    // Editing again starts from the newer version; the kept text stays until dismissed.
    editor = editorReducer(editor, { type: 'edit', file: { content: '# USER\n- Coffee\n', version: 'v2' } });
    expect(editor).toEqual({
      draft: { text: '# USER\n- Coffee\n', version: 'v2' },
      stale: false,
      kept: '# USER\n- Tea\n',
    });
    expect(editorReducer(editor, { type: 'dismissKept' }).kept).toBeUndefined();
    expect(editorReducer(editor, { type: 'close' })).toEqual({
      draft: undefined,
      stale: false,
      kept: '# USER\n- Tea\n',
    });
  });

  it('renders the About note as escaped text outside the file content', () => {
    const html = renderToStaticMarkup(
      <AboutNote
        about={{
          purpose: '<b>Persona</b>',
          writers: ['user'],
          handEdits: 'kept',
          readOnly: false,
          note: 'User-owned',
          known: true,
        }}
      />,
    );
    expect(html).toContain('aria-label="About this file"');
    expect(html).toContain('About this file.');
    expect(html).toContain('&lt;b&gt;Persona&lt;/b&gt;');
    expect(html).toContain('Written by: User · Manual edits are kept. User-owned');
    expect(html).toContain('This description is not part of the file');
  });
});

describe('the System Files domain', () => {
  async function openSession() {
    const { transport, sockets } = fakeTransport();
    const session = new Session(transport);
    session.start();
    await settle();
    const socket = sockets[0]!;
    socket.open();
    return { session, socket };
  }
  const last = (socket: FakeSocket) => socket.sent.at(-1) as { t: string; requestId: string };
  const file: SystemFileContent = {
    ...entry('USER.md'),
    content: '# USER\n',
    truncated: false,
    version: 'v1',
    about: { purpose: 'About you.', writers: ['user', 'agent'], handEdits: 'kept', readOnly: false, known: true },
    history: [{ hash: 'abc1234', date: '2026-10-01T00:00:00Z', message: 'User edit: USER.md' }],
  };

  it('keeps the tree it listed, and reads, writes and restores a file by its version', async () => {
    const { session, socket } = await openSession();
    const files = session.domains.systemFiles;
    const listed = files.list();
    expect(last(socket).t).toBe('files.list');
    socket.receive({
      t: 'files.listing',
      requestId: last(socket).requestId,
      folders: ['people'],
      files: [entry('USER.md')],
    });
    expect(await listed).toEqual({ folders: ['people'], files: [entry('USER.md')] });
    expect(session.store.get().systemFiles.tree).toEqual({ folders: ['people'], files: [entry('USER.md')] });

    const read = files.read('USER.md');
    expect(last(socket)).toMatchObject({ t: 'files.read', path: 'USER.md' });
    socket.receive({ t: 'files.content', requestId: last(socket).requestId, file });
    expect(await read).toEqual(file);

    const written = files.write('USER.md', '# USER\n- Tea\n', 'v1');
    expect(last(socket)).toMatchObject({
      t: 'files.write',
      path: 'USER.md',
      content: '# USER\n- Tea\n',
      version: 'v1',
    });
    socket.receive({
      t: 'files.content',
      requestId: last(socket).requestId,
      saved: true,
      file: { ...file, version: 'v2' },
    });
    expect((await written).version).toBe('v2');

    const restored = files.restore('USER.md', 'abc1234', 'v2');
    expect(last(socket)).toMatchObject({ t: 'files.restore', path: 'USER.md', hash: 'abc1234', version: 'v2' });
    socket.receive({ t: 'error', code: 'input', message: 'This file has changed.', requestId: last(socket).requestId });
    await expect(restored).rejects.toThrow('This file has changed.');
  });
});
