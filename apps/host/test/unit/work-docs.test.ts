// Documents and decks the agent writes into /work, and workspace files for the page's previews: names from titles,
// a `doc` card in the conversation, deck checks with errors the model can fix, decks kept out of uploads and
// documents, and asset reads and saves (MIME by content, `conflict` for a file changed since it was read, the remote
// policy for a previewed page's dependencies).
import { createHash } from 'node:crypto';
import type { ChatItem } from '@mose/protocol';
import { describe, expect, it } from 'vitest';
import type { readPublicResource } from '../../src/links/public-fetch.ts';
import type { HostTool, TurnScope } from '../../src/tools/host-tool.ts';
import { Assets, assetType } from '../../src/work/assets.ts';
import { deckPath, docTools } from '../../src/work/doc-tools.ts';
import { DocError, DocStore, docFileName, docSummary } from '../../src/work/docs.ts';
import { WorkPathError } from '../../src/work/paths.ts';
import { MemoryWorkFiles } from './helpers/memory-work-files.ts';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

function tools() {
  const work = new MemoryWorkFiles();
  const docs = new DocStore(work);
  const posted: [string, ChatItem, string][] = [];
  const set = docTools({
    docs,
    files: work,
    post: (conversation, item, turnId) => posted.push([conversation, item, turnId]),
  });
  const byName = (name: string) => set.find(tool => tool.name === name) as HostTool;
  const call = (name: string, input: unknown, conversation = 'topic-1') =>
    byName(name).execute(input, { callId: 'c1', scope: { conversation, turnId: 'turn-1' } as TurnScope });
  const json = async (name: string, input: unknown) => {
    const outcome = await call(name, input);
    const part = outcome.content[0];
    return JSON.parse(part?.type === 'text' ? part.text : 'null');
  };
  return { work, docs, posted, call, json };
}

describe('documents', () => {
  it('are named after their title, never over another, and keep their name when replaced', async () => {
    const { work, docs } = tools();
    const first = await docs.write({ title: ' Trip  to Kyoto ', markdown: '# Plan\n\nDay one: temples.' });
    const second = await docs.write({ title: 'Trip to Kyoto', markdown: 'Another plan' });
    expect([first.docId, second.docId]).toEqual([
      '/work/documents/Trip to Kyoto.md',
      '/work/documents/Trip to Kyoto-2.md',
    ]);
    expect(first.summary).toBe('Day one: temples.');
    const replaced = await docs.write({ title: 'New title', markdown: 'Day one: shrines.', docId: first.docId });
    expect(replaced.docId).toBe(first.docId);
    expect(work.text(first.docId)).toBe('Day one: shrines.');
    expect((await docs.list()).map(doc => doc.title)).toEqual(['Trip to Kyoto', 'Trip to Kyoto-2']);
  });

  it('turn titles into safe file names', () => {
    expect(docFileName('../../etc/passwd')).toBe('-..-etc-passwd.md');
    expect(docFileName('a/b\\c:d*e?"<f>%2e')).toBe('a-b-c d e f 2e.md');
    expect(docFileName('...')).toBe('Untitled.md');
    expect(docFileName('con')).toBe('con_.md');
    expect(Buffer.byteLength(docFileName('文'.repeat(200)))).toBeLessThanOrEqual(255);
    expect(docSummary('# Title\n\n| a | b |\n```\ncode\n```\n- **First** [line](https://x)')).toBe('First line');
  });

  it('are read and replaced only by an id inside /work/documents', async () => {
    const { work, docs } = tools();
    work.put('/work/uploads/2026-12-07/a.md', 'upload');
    work.put('/work/secret.md', 'secret');
    for (const docId of [
      '/work/uploads/2026-12-07/a.md',
      '/work/secret.md',
      '/work/documents/../secret.md',
      '/work/documents/%2e%2e/secret.md',
      '/work/documents/sub/a.md',
      '/work/Documents/a.md',
      '/work/documents/missing.md',
    ]) {
      await expect(docs.read(docId)).rejects.toBeInstanceOf(DocError);
      await expect(docs.write({ title: 'x', markdown: 'x', docId })).rejects.toBeInstanceOf(DocError);
    }
    expect(work.text('/work/secret.md')).toBe('secret');
    expect(work.calls.some(call => call.includes('secret') || call.includes('uploads'))).toBe(false);
  });
});

describe('the document tools', () => {
  it('doc_write puts a card that opens the document into the conversation; doc_read reads and lists', async () => {
    const t = tools();
    const written = await t.json('doc_write', { title: 'Garden plan', markdown: 'Plant tomatoes in May.' });
    expect(written).toEqual({ docId: '/work/documents/Garden plan.md', title: 'Garden plan', updated: false });
    expect(t.posted).toEqual([
      [
        'topic-1',
        {
          id: expect.stringMatching(/^doc-/),
          kind: 'doc',
          docId: '/work/documents/Garden plan.md',
          title: 'Garden plan',
          summary: 'Plant tomatoes in May.',
          updatedAt: expect.any(String),
        },
        'turn-1',
      ],
    ]);
    expect(await t.json('doc_read', { docId: written.docId })).toMatchObject({ markdown: 'Plant tomatoes in May.' });
    expect(await t.json('doc_read', {})).toEqual([
      expect.objectContaining({ docId: written.docId, title: 'Garden plan' }),
    ]);
    await expect(t.call('doc_read', { docId: '/work/../etc/passwd' })).rejects.toThrow('There is no such document.');
    await expect(t.call('doc_write', { title: ' ', markdown: 'x' })).rejects.toThrow(/title must be/);
  });

  it('deck_write checks the deck, names the field to fix, and writes JSON the page reads', async () => {
    const t = tools();
    const pages = [
      { layout: 'cover', heading: 'Q3 review' },
      { layout: 'content', heading: 'Numbers', points: ['Revenue +12%'], speakerNotes: '' },
    ];
    const result = await t.json('deck_write', { file: 'q3-review', name: 'Q3 [review]', accent: '#AABBCC', pages });
    expect(result).toEqual({
      path: '/work/q3-review.deck.json',
      pages: 2,
      link: '[Q3  review ](/work/q3-review.deck.json)',
    });
    expect(JSON.parse(t.work.text('/work/q3-review.deck.json')!)).toEqual({
      deck: 1,
      name: 'Q3 [review]',
      accent: '#aabbcc',
      pages: [
        { layout: 'cover', heading: 'Q3 review' },
        { layout: 'content', heading: 'Numbers', points: ['Revenue +12%'] },
      ],
    });
    const seven = { layout: 'content', heading: 'x', points: Array.from({ length: 7 }, () => 'p') };
    await expect(t.call('deck_write', { file: 'd', name: 'D', pages: [seven] })).rejects.toThrow(
      'points on page 1: at most 6; move the rest to another page.',
    );
    await expect(t.call('deck_write', { file: 'd', name: 'D', accent: 'red', pages })).rejects.toThrow(/#rrggbb/);
  });

  it('deck_write writes inside /work only, and never into uploads or documents', async () => {
    expect(deckPath('talks/q3')).toBe('/work/talks/q3.deck.json');
    expect(deckPath('/work/talks/q3.json')).toBe('/work/talks/q3.deck.json');
    for (const file of [
      '../q3',
      'talks/../../etc/q3',
      '/etc/q3',
      '/Work/q3',
      '/work/uploads/2026-12-07/x',
      '/work/documents/x',
      'a%2f..%2fb',
      'talks\\q3',
      '  ',
    ])
      expect(() => deckPath(file)).toThrow(WorkPathError);
    const t = tools();
    await expect(
      t.call('deck_write', { file: '/work/uploads/x', name: 'D', pages: [{ layout: 'cover', heading: 'x' }] }),
    ).rejects.toThrow(/cannot be written into/);
    expect(t.work.files.size).toBe(0);
  });
});

describe('workspace files for previews', () => {
  it('are typed by their bytes, and text by its extension (stylesheets and scripts as such)', () => {
    expect(assetType('a.png', Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))).toEqual({
      mime: 'image/png',
      kind: 'image',
    });
    expect(assetType('a.png', Buffer.from('not a png'))).toEqual({ mime: 'text/plain; charset=utf-8', kind: 'text' });
    expect(assetType('site.css', Buffer.from('p{}')).mime).toBe('text/css; charset=utf-8');
    expect(assetType('app.js', Buffer.from('run()')).mime).toBe('text/javascript; charset=utf-8');
    expect(assetType('page.html', Buffer.from('<p>')).kind).toBe('html');
    expect(assetType('x.svg', Buffer.from('<script>alert(1)</script>')).kind).toBe('text');
    expect(assetType('blob', Buffer.from([0, 1, 2]))).toEqual({ mime: 'application/octet-stream', kind: 'file' });
  });

  it('are read and saved only inside /work, never over an upload, and a save over a newer file is a conflict', async () => {
    const work = new MemoryWorkFiles();
    work.put('/work/files/site/index.html', '<p>one</p>');
    const assets = new Assets({ files: work });
    const read = await assets.get('/work/files/site/index.html');
    expect(read).toMatchObject({ name: 'index.html', kind: 'html', version: sha('<p>one</p>') });
    for (const path of ['/work/../etc/passwd', '/work/files/%2e%2e/x', '/WORK/files/x', 'C:\\x', '/etc/passwd'])
      await expect(assets.get(path)).rejects.toMatchObject({ code: 'invalid_path' });
    await expect(assets.get('/work/missing.png')).rejects.toMatchObject({ code: 'not_found' });

    const saved = await assets.save('/work/files/site/index.html', '<p>two</p>', read.version!);
    expect(work.text('/work/files/site/index.html')).toBe('<p>two</p>');
    await expect(assets.save('/work/files/site/index.html', '<p>three</p>', read.version!)).rejects.toMatchObject({
      code: 'conflict',
    });
    expect(work.text('/work/files/site/index.html')).toBe('<p>two</p>');
    expect(saved.version).toBe(sha('<p>two</p>'));
    work.put('/work/a.png', 'x');
    await expect(assets.save('/work/a.png', 'y', sha('x'))).rejects.toMatchObject({ code: 'invalid_request' });
    work.put('/work/deck.deck.json', '{}');
    await expect(assets.save('/work/deck.deck.json', '{oops', sha('{}'))).rejects.toMatchObject({
      code: 'invalid_request',
    });
    await expect(assets.save('/work/../etc/x.html', 'x', sha('x'))).rejects.toMatchObject({ code: 'invalid_path' });
    work.put('/work/uploads/2026-12-07/1a2b3c4d-notes.md', 'mine');
    await expect(assets.save('/work/uploads/2026-12-07/1a2b3c4d-notes.md', 'x', sha('mine'))).rejects.toMatchObject({
      code: 'forbidden',
    });
    expect(work.text('/work/uploads/2026-12-07/1a2b3c4d-notes.md')).toBe('mine');
  });

  it('reads a web dependency only under the host policy, typed by what it is', async () => {
    const fetched: string[] = [];
    const fetchPublic = (async (url: string) => {
      fetched.push(url);
      return { url, bytes: Buffer.from('@font-face{}'), contentType: 'text/css; charset=utf-8' };
    }) as unknown as typeof readPublicResource;
    const assets = new Assets({ files: new MemoryWorkFiles(), fetchPublic });
    const css = await assets.get('https://fonts.example.com/css2?family=Inter');
    expect(css).toMatchObject({ mime: 'text/css; charset=utf-8', kind: 'text', name: 'css2' });
    for (const url of ['https://127.0.0.1/a.css', 'https://user:pw@example.com/a.css', 'https://localhost/a.css'])
      await expect(assets.get(url)).rejects.toMatchObject({ code: 'forbidden' });
    expect(fetched).toEqual(['https://fonts.example.com/css2?family=Inter']);
    await expect(assets.get('http://example.com/a.css')).rejects.toMatchObject({ code: 'invalid_path' });
  });
});
