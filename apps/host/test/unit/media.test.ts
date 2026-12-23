// Images and PDFs the model sees as the files themselves (chat/media.ts, work/chat-images.ts): what a page may send,
// what a message stores (a reference to /work, never the bytes), the parts the model receives on every turn that
// replays it, the history pages load, and what the context budget makes of a long PDF. No real model.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FilePart, ModelMessage } from 'ai';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { fitToBudget, TRIMMED_OUTPUT } from '../../src/chat/context-budget.ts';
import {
  fitImage,
  IMAGE_TOKENS,
  MAX_SENT_IMAGE_SIDE,
  MEDIA_SCHEME,
  mediaPart,
  mediaResolver,
  mediaTokens,
  PDF_PAGE_TOKENS,
  pdfPages,
} from '../../src/chat/media.ts';
import { userMessage } from '../../src/chat/turn-input.ts';
import { INVALID_IMAGE, imageName, MAX_THUMB_URL, parseImages, thumbnail } from '../../src/work/chat-images.ts';
import { UploadIndex } from '../../src/work/upload-index.ts';
import { Uploads } from '../../src/work/uploads.ts';
import { harness, slowTool } from './helpers/harness.ts';
import { MemoryWorkFiles } from './helpers/memory-work-files.ts';
import { deferred, promptText, until } from './helpers/scripted-model.ts';

const png = (width = 40, height = 30) =>
  sharp({ create: { width, height, channels: 3, background: '#c03030' } })
    .png()
    .toBuffer();
const dataUrl = (bytes: Buffer, type = 'png') => `data:image/${type};base64,${bytes.toString('base64')}`;
/** A PDF with `n` page objects (the page tree says so too). */
const pdf = (n: number) =>
  Buffer.from(
    `%PDF-1.4\n1 0 obj << /Type /Pages /Count ${n} >> endobj\n${'2 0 obj << /Type /Page /Parent 1 0 R >> endobj\n'.repeat(n)}`,
  );

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function uploads(work = new MemoryWorkFiles()) {
  const dir = mkdtempSync(join(tmpdir(), 'mose-media-'));
  dirs.push(dir);
  return { work, uploads: new Uploads({ files: work, index: new UploadIndex(join(dir, 'uploads.json')) }) };
}

/** The file parts of the model call's last user message (before the host's own context lines). */
const fileParts = (prompt: any[]) =>
  prompt
    .filter(message => message.role === 'user')
    .flatMap(message => message.content.filter((part: any) => part.type === 'file'));
const bytesOf = (part: any): Buffer => {
  const data = part.data?.type === 'data' ? part.data.data : part.data;
  return Buffer.from(typeof data === 'string' ? Buffer.from(data, 'base64') : data);
};

describe('images a page sends with a message', () => {
  it('takes PNG, JPEG, WebP and GIF data URLs whose bytes match, named with the extension that was sent', async () => {
    const bytes = await png();
    const [image] = parseImages([{ data: dataUrl(bytes), name: 'IMG_0001.HEIC' }]);
    expect(image).toMatchObject({ name: 'IMG_0001.png', kind: 'png', safeName: 'IMG_0001.png' });
    expect(image!.bytes.equals(bytes)).toBe(true);
    expect(imageName(undefined, 'jpeg')).toBe('image.jpg');
    expect(imageName('photo.JPG', 'jpeg')).toBe('photo.JPG');
    expect(imageName('../../etc/passwd', 'gif')).toBe('passwd.gif');
  });

  it('refuses another type, bytes that do not match, a URL too long, and more than MAX_IMAGES', async () => {
    const bytes = await png();
    for (const data of [
      `data:image/svg+xml;base64,${bytes.toString('base64')}`,
      dataUrl(bytes, 'jpeg'),
      'data:image/png;base64,AA',
      `data:image/png;base64,${'A'.repeat(2_000_000)}`,
      'https://example.com/cat.png',
    ])
      expect(() => parseImages([{ data }])).toThrow(INVALID_IMAGE);
    expect(() => parseImages(Array.from({ length: 9 }, () => ({ data: dataUrl(bytes) })))).toThrow(/up to 8 images/);
  });

  it('makes a small JPEG thumbnail of its own, whatever the page sent', async () => {
    const thumb = await thumbnail(await png(3000, 2000));
    expect(thumb).toMatch(/^data:image\/jpeg;base64,/);
    expect(thumb.length).toBeLessThanOrEqual(MAX_THUMB_URL);
    const meta = await sharp(Buffer.from(thumb.split(',')[1]!, 'base64')).metadata();
    expect([meta.width, meta.height]).toEqual([320, 213]);
    await expect(thumbnail(Buffer.from('not an image'))).rejects.toThrow(/Cannot read this image/);
  });

  it('are saved in /work, listed only once the message is taken, and removed when it is refused', async () => {
    const { work, uploads: store } = uploads();
    const saved = await store.saveImages(parseImages([{ data: dataUrl(await png()), name: 'cat.png' }]));
    const [image] = saved.images;
    expect(image).toMatchObject({
      name: 'cat.png',
      mediaType: 'image/png',
      path: expect.stringMatching(/^\/work\/uploads\//),
    });
    expect(work.files.has(image!.path)).toBe(true);
    expect(store.list()).toEqual([]);
    store.keepImages(saved, 't1');
    expect(store.list()).toEqual([expect.objectContaining({ path: image!.path, kind: 'png', conversation: 't1' })]);
    const refused = await store.saveImages(parseImages([{ data: dataUrl(await png()) }]));
    await store.dropImages(refused);
    expect(work.files.has(refused.images[0]!.path)).toBe(false);
  });
});

describe('the files a model call reads', () => {
  const ref = (path: string, mediaType = 'image/png', tokens = IMAGE_TOKENS) =>
    mediaPart({ path, name: path.split('/').pop()!, mediaType, tokens });

  it('stores a reference and reads each file once for the turn, a deleted one becoming a note', async () => {
    const work = new MemoryWorkFiles();
    const bytes = await png();
    work.put('/work/uploads/a.png', bytes);
    const message = userMessage('look', { media: [ref('/work/uploads/a.png'), ref('/work/uploads/gone.png')] });
    expect(JSON.stringify(message)).toContain(`"data":"${MEDIA_SCHEME}/work/uploads/a.png"`);
    expect(JSON.stringify(message)).not.toContain(bytes.toString('base64').slice(0, 40));
    const resolve = mediaResolver(work);
    const first = await resolve([message]);
    const second = await resolve([message, { role: 'assistant', content: 'ok' }, message]);
    const content = first.messages[0]!.content as any[];
    expect(first.changed).toBe(true);
    expect(content[1]).toMatchObject({ type: 'file', mediaType: 'image/png', filename: 'a.png' });
    expect(Buffer.from(content[1].data).equals(bytes)).toBe(true);
    expect(content[1].providerOptions).toBeUndefined();
    expect(content[2]).toEqual({
      type: 'text',
      text: '[The image “gone.png” (/work/uploads/gone.png) was deleted, so it can no longer be shown.]',
    });
    expect(second.messages).toHaveLength(3);
    expect(work.calls.filter(call => call.startsWith('read'))).toEqual([
      'read /work/uploads/a.png',
      'read /work/uploads/gone.png',
    ]);
    // Messages without references come back as they were.
    const plain: ModelMessage[] = [{ role: 'user', content: 'hi' }];
    expect(await resolve(plain)).toEqual({ messages: plain, changed: false });
  });

  it('tries a file the workspace could not give again at the next step', async () => {
    const work = new MemoryWorkFiles();
    work.put('/work/uploads/a.png', await png());
    const resolve = mediaResolver(work);
    const message = userMessage('', { media: [ref('/work/uploads/a.png')] });
    work.failWith = 'unavailable';
    const failed = await resolve([message]);
    expect(promptText(failed.messages[0])).toContain('could not be read from the workspace right now');
    work.failWith = undefined;
    const later = await resolve([message]);
    expect((later.messages[0]!.content as any[]).some(part => part.type === 'file')).toBe(true);
  });

  it('scales a large picture down to a JPEG, and leaves a small one and a PDF as they are', async () => {
    const big = await png(4000, 1000);
    const fitted = await fitImage(big, 'image/png');
    expect(fitted.mediaType).toBe('image/jpeg');
    const meta = await sharp(Buffer.from(fitted.bytes)).metadata();
    expect([meta.width, meta.height]).toEqual([MAX_SENT_IMAGE_SIDE, 512]);
    const small = await png();
    expect(await fitImage(small, 'image/png')).toEqual({ bytes: small, mediaType: 'image/png' });
    const work = new MemoryWorkFiles();
    work.put('/work/uploads/r.pdf', pdf(2));
    const [message] = (
      await mediaResolver(work)([userMessage('', { media: [ref('/work/uploads/r.pdf', 'application/pdf')] })])
    ).messages;
    const part = (message!.content as any[]).find(item => item.type === 'file');
    expect(part.mediaType).toBe('application/pdf');
    expect(Buffer.from(part.data).equals(pdf(2))).toBe(true);
  });
});

describe('what images and PDFs cost the context', () => {
  it('counts a PDF by its pages, from its page objects or its page tree', () => {
    expect(pdfPages(pdf(7))).toBe(7);
    expect(pdfPages(Buffer.from('%PDF-1.5\n<< /Count 31 /Type /Pages /Kids [] >>'))).toBe(31);
    expect(pdfPages(Buffer.from('%PDF-1.5\nstream compressed'))).toBeUndefined();
    const part = mediaPart({
      path: '/work/uploads/r.pdf',
      name: 'r.pdf',
      mediaType: 'application/pdf',
      tokens: 40_000,
    });
    expect(mediaTokens(part)).toBe(40_000);
    expect(mediaTokens({ type: 'file', mediaType: 'application/pdf', data: new Uint8Array(250_000) })).toBe(
      3 * PDF_PAGE_TOKENS,
    );
    expect(mediaTokens({ type: 'image', image: 'x' })).toBe(IMAGE_TOKENS);
    expect(mediaTokens({ type: 'text', text: 'x' })).toBeUndefined();
  });

  it('removes older messages’ files before dropping exchanges, and keeps the newest message’s', async () => {
    const pdfRef = (name: string) =>
      mediaPart({ path: `/work/uploads/${name}`, name, mediaType: 'application/pdf', tokens: 30_000 });
    const messages: ModelMessage[] = [
      userMessage('read this', { media: [pdfRef('old.pdf')] }),
      { role: 'assistant', content: 'It is about cats.' },
      userMessage('and this', { media: [pdfRef('new.pdf')] }),
    ];
    const fitted = fitToBudget(messages, 40_000);
    expect(fitted.droppedMessages).toBe(0);
    expect(fitted.trimmedOutputs).toBe(1);
    expect(promptText(fitted.messages[0])).toContain(
      '[The PDF “old.pdf” (/work/uploads/old.pdf) was removed here to save context. It is still saved in the workspace.]',
    );
    expect(promptText(fitted.messages[0])).toContain('read this');
    expect((fitted.messages[2]!.content as FilePart[]).some(part => part.type === 'file')).toBe(true);
    expect(fitted.tokens).toBeLessThan(40_000);
    // A file that was read in (bytes) is still costed and named by its reference.
    const work = new MemoryWorkFiles();
    work.put('/work/uploads/old.pdf', pdf(1));
    work.put('/work/uploads/new.pdf', pdf(1));
    const read = (await mediaResolver(work)(messages)).messages;
    const again = fitToBudget(read, 40_000);
    expect(promptText(again.messages[0])).toContain('“old.pdf” (/work/uploads/old.pdf) was removed');
    expect(TRIMMED_OUTPUT).toContain('Output removed');
  });
});

describe('a conversation with images and PDFs', () => {
  async function withImage() {
    const work = new MemoryWorkFiles();
    const bytes = await png();
    work.put('/work/uploads/2026-12-13/ab-cat.png', bytes);
    work.put('/work/uploads/2026-12-13/cd-plan.pdf', pdf(3));
    const h = harness([{ text: 'A red rectangle.' }, { text: 'Still red.' }], { media: work });
    const image = {
      thumb: 'data:image/jpeg;base64,AAAA',
      path: '/work/uploads/2026-12-13/ab-cat.png',
      name: 'cat.png',
      mediaType: 'image/png',
    };
    const plan = mediaPart({
      path: '/work/uploads/2026-12-13/cd-plan.pdf',
      name: 'plan.pdf',
      mediaType: 'application/pdf',
      tokens: 3 * PDF_PAGE_TOKENS,
    });
    const files = {
      files: [{ path: '/work/uploads/2026-12-13/cd-plan.pdf', name: 'plan.pdf', kind: 'pdf', size: 10 }],
      note: '[Attachments] The user attached 1 file to this message.',
      media: [plan],
    };
    return { work, bytes, h, image, files };
  }

  it('sends the image and the PDF as files, shows the thumbnail, and replays them in the next turn', async () => {
    const { work, bytes, h, image, files } = await withImage();
    await h.conversation.send('', { images: [image], files });
    await h.conversation.idle();
    const [first] = fileParts(h.scripted.calls[0]!.prompt);
    expect(first).toMatchObject({ type: 'file', mediaType: 'image/png', filename: 'cat.png' });
    expect(bytesOf(first).equals(bytes)).toBe(true);
    const sent = fileParts(h.scripted.calls[0]!.prompt);
    expect(sent.map((part: any) => part.mediaType)).toEqual(['image/png', 'application/pdf']);
    expect(bytesOf(sent[1]).equals(pdf(3))).toBe(true);
    const text = promptText(h.scripted.calls[0]!.prompt.at(-1));
    expect(text).toContain('[Images] The user attached an image to this message, shown below.');
    expect(text).toContain(`- cat.png: ${image.path}`);
    expect(text).toContain('[Attachments] The user attached 1 file');
    // The history keeps the thumbnail and where the original is, and the stored message only the references.
    const user = h.store.page().items.find(item => item.kind === 'user');
    expect(user).toMatchObject({
      images: [{ thumb: image.thumb, path: image.path, name: 'cat.png' }],
      files: files.files,
    });
    expect(h.conversation.snapshot().items[0]).toMatchObject({ images: [{ path: image.path }] });
    expect(JSON.stringify(h.store.messages())).not.toContain(bytes.toString('base64').slice(0, 40));
    // The next turn replays them from /work.
    await h.conversation.send('what colour was it?');
    await h.conversation.idle();
    const replayed = fileParts(h.scripted.calls[1]!.prompt);
    expect(replayed.map((part: any) => part.mediaType)).toEqual(['image/png', 'application/pdf']);
    expect(bytesOf(replayed[0]).equals(bytes)).toBe(true);
    // Deleted from the Library: the model is told, and the turn still runs.
    work.files.delete(image.path);
    await h.conversation.send('again?');
    await h.conversation.idle();
    expect(fileParts(h.scripted.calls[2]!.prompt).map((part: any) => part.mediaType)).toEqual(['application/pdf']);
    expect(h.scripted.calls[2]!.prompt.map(promptText).join('\n')).toContain('“cat.png”');
    expect(h.turns().at(-1)!.last?.outcome).toBe('completed');
  });

  it('refuses media it could not read, and a message whose PDFs would not leave room in the context', async () => {
    const { h, image, files } = await withImage();
    const huge = {
      ...files,
      media: [mediaPart({ path: '/work/uploads/x.pdf', name: 'x.pdf', mediaType: 'application/pdf', tokens: 90_000 })],
    };
    await expect(h.conversation.send('read', { files: huge })).rejects.toThrow(/too long for the model/);
    const bare = harness([], {});
    await expect(bare.conversation.send('look', { images: [image] })).rejects.toThrow(/workspace is not available/);
    expect(h.store.page().items).toEqual([]);
    expect(bare.store.page().items).toEqual([]);
  });

  it('reads an image sent mid-turn into the next step, and stores it as a reference', async () => {
    const work = new MemoryWorkFiles();
    const bytes = await png();
    work.put('/work/uploads/a.png', bytes);
    const release = deferred();
    const h = harness([{ tools: [{ name: 'slow', input: {} }] }, { text: 'I see it.' }], {
      media: work,
      tools: [slowTool('slow', release.promise)],
    });
    await h.conversation.send('first');
    await until(() => h.conversation.turn.phase === 'working');
    const image = {
      thumb: 'data:image/jpeg;base64,AAAA',
      path: '/work/uploads/a.png',
      name: 'a.png',
      mediaType: 'image/png',
    };
    await h.conversation.send('this one', { images: [image] });
    await h.conversation.idle();
    expect(fileParts(h.scripted.calls[0]!.prompt)).toEqual([]);
    const [part] = fileParts(h.scripted.calls[1]!.prompt);
    expect(bytesOf(part).equals(bytes)).toBe(true);
    const stored = h.store.messages().filter(message => message.role === 'user');
    expect(JSON.stringify(stored[1])).toContain(`${MEDIA_SCHEME}/work/uploads/a.png`);
  });

  it('fails the turn with the provider’s own words when it refuses a file', async () => {
    const work = new MemoryWorkFiles();
    work.put('/work/uploads/a.png', await png());
    const h = harness([{ error: new Error('image exceeds 5 MB maximum') }], { media: work });
    await h.conversation.send('look', {
      images: [
        { thumb: 'data:image/jpeg;base64,AAAA', path: '/work/uploads/a.png', name: 'a.png', mediaType: 'image/png' },
      ],
    });
    await h.conversation.idle();
    expect(h.turns().at(-1)!.last).toMatchObject({
      outcome: 'failed',
      detail: expect.stringContaining('5 MB maximum'),
    });
  });
});
