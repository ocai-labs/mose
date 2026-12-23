import { createRequire } from 'node:module';
import JSZip from 'jszip';
import PptxGenJS from 'pptxgenjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertOfficeArchive, validateOfficeArchive } from '@/lib/preview/office-zip.ts';
import { readPptxPreview } from '@/lib/preview/pptx-preview.ts';

// Mammoth already carries this XML implementation; the application uses native DOMParser.
const require = createRequire(import.meta.url);
const { DOMParser } = createRequire(require.resolve('mammoth'))('@xmldom/xmldom');
afterEach(() => vi.unstubAllGlobals());
const archive = async () =>
  new JSZip().file('word/document.xml', '<document/>').generateAsync({ type: 'uint8array', compression: 'DEFLATE' });

describe('Office archive boundary', () => {
  it('accepts ordinary Office packages and streaming data descriptors', async () => {
    const bytes = await archive();
    expect(() => assertOfficeArchive(bytes)).not.toThrow();
    const streamed = await new JSZip()
      .file('ppt/presentation.xml', '<p/>')
      .generateAsync({ type: 'uint8array', streamFiles: true });
    expect(() => assertOfficeArchive(streamed)).not.toThrow();
    await expect(validateOfficeArchive(streamed)).resolves.toBeUndefined();
  });
  it('rejects actual inflated data even when both ZIP headers understate its size', async () => {
    const bytes = await new JSZip()
      .file('word/document.xml', new Uint8Array(17 * 1024 * 1024))
      .generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
    const view = new DataView(bytes.buffer),
      central = view.getUint32(bytes.length - 6, true);
    // The archive also contains a directory; choose the document entry.
    let offset = central;
    while (view.getUint32(offset + 24, true) === 0)
      offset +=
        46 + view.getUint16(offset + 28, true) + view.getUint16(offset + 30, true) + view.getUint16(offset + 32, true);
    view.setUint32(offset + 24, 10, true);
    view.setUint32(view.getUint32(offset + 42, true) + 22, 10, true);
    expect(() => assertOfficeArchive(bytes)).not.toThrow();
    await expect(validateOfficeArchive(bytes)).rejects.toThrow();
  });
  it('rejects malformed directories, encrypted packages, ZIP64 and oversized inflated parts', async () => {
    for (const [field, value, message] of [
      [8, 1, 'Encrypted'],
      [24, 17 * 1024 * 1024, 'size exceeds'],
      [24, 0xffffffff, 'ZIP64'],
    ] as const) {
      const bytes = await archive(),
        view = new DataView(bytes.buffer);
      const end = bytes.length - 22,
        central = view.getUint32(end + 16, true);
      if (field === 8) view.setUint16(central + field, value, true);
      else view.setUint32(central + field, value, true);
      expect(() => assertOfficeArchive(bytes)).toThrow(message);
    }
    const truncated = (await archive()).subarray(0, 30);
    expect(() => assertOfficeArchive(truncated)).toThrow('complete');
  });
  it('rejects traversal, duplicate names, entry-count overflow and symlinks', async () => {
    const traversal = await new JSZip().file('../outside.xml', 'x').generateAsync({ type: 'uint8array' });
    expect(() => assertOfficeArchive(traversal)).toThrow('paths');
    const symlink = await new JSZip()
      .file('link', 'outside', { unixPermissions: 0xa1ff })
      .generateAsync({ type: 'uint8array', platform: 'UNIX' });
    expect(() => assertOfficeArchive(symlink)).toThrow('symbolic links');
    const bytes = await archive();
    new DataView(bytes.buffer).setUint16(bytes.length - 12, 10001, true);
    new DataView(bytes.buffer).setUint16(bytes.length - 14, 10001, true);
    expect(() => assertOfficeArchive(bytes)).toThrow('directory exceeds');
    const duplicates = await new JSZip().file('a.xml', 'a').file('b.xml', 'b').generateAsync({ type: 'uint8array' });
    const view = new DataView(duplicates.buffer),
      first = view.getUint32(duplicates.length - 6, true);
    const second =
      first +
      46 +
      view.getUint16(first + 28, true) +
      view.getUint16(first + 30, true) +
      view.getUint16(first + 32, true);
    duplicates[second + 46] = 'a'.charCodeAt(0);
    expect(() => assertOfficeArchive(duplicates)).toThrow('duplicate');
  });
});

async function deck() {
  const presentation = new PptxGenJS();
  presentation.layout = 'LAYOUT_WIDE';
  presentation.title = 'Preview deck';
  const slide = presentation.addSlide();
  slide.addText('First slide: <safe text>', { x: 1, y: 1, w: 8, h: 1, fontSize: 24 });
  slide.addTable(
    [
      [{ text: 'Item' }, { text: 'Amount' }],
      [{ text: 'Test' }, { text: '$20' }],
    ],
    { x: 1, y: 2.5, w: 6, h: 1, fontSize: 16 },
  );
  slide.addImage({
    data: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    x: 9,
    y: 1,
    w: 1,
    h: 1,
  });
  slide.addNotes('This is a speaker note.');
  presentation.addSlide().addText('Second slide', { x: 1, y: 1, w: 8, h: 1 });
  return (await presentation.write({ outputType: 'uint8array' })) as Uint8Array;
}

describe('PowerPoint archive preview', () => {
  it('reads a real generated document including text, tables, pictures, title and notes', async () => {
    vi.stubGlobal('DOMParser', DOMParser);
    const result = await readPptxPreview(await deck());
    expect(result.title).toBe('Preview deck');
    expect(result.pages).toHaveLength(2);
    expect(result.pages[0]!.html).toContain('First slide: &lt;safe text&gt;');
    expect(result.pages[0]!.html).toContain('<table');
    expect(result.pages[0]!.html).toContain('$20');
    expect(result.pages[0]!.html).toContain('data:image/png;base64,');
    expect(result.pages[0]!.notes).toContain('speaker note');
    expect(result.pages[1]!.title).toBe('Second slide');
  });
  it('follows presentation order and never loads external relationship images', async () => {
    vi.stubGlobal('DOMParser', DOMParser);
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const zip = await JSZip.loadAsync(await deck());
    const original = await zip.file('ppt/presentation.xml')!.async('string');
    const ids = original.match(/<p:sldId\s[^>]+\/>/g)!;
    zip.file(
      'ppt/presentation.xml',
      original.replace(ids[0]!, '__FIRST__').replace(ids[1]!, ids[0]!).replace('__FIRST__', ids[1]!),
    );
    const relationships = await zip.file('ppt/slides/_rels/slide1.xml.rels')!.async('string');
    zip.file(
      'ppt/slides/_rels/slide1.xml.rels',
      relationships.replace(
        /Target="\.\.\/media\/[^"]+"/g,
        'Target="https://example.invalid/tracker.png" TargetMode="External"',
      ),
    );
    const result = await readPptxPreview(await zip.generateAsync({ type: 'uint8array' }));
    expect(result.pages[0]!.title).toBe('Second slide');
    expect(result.pages[1]!.html).not.toContain('tracker.png');
    expect(result.warnings.join(' ')).toContain('Externally linked');
    expect(fetch).not.toHaveBeenCalled();
  });
});
