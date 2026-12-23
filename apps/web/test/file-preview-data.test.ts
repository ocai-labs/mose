import type { WorkspaceAsset } from '@mose/protocol';
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { artifactResource } from '@/lib/preview/artifact-content.ts';
import {
  assetSize,
  columnName,
  MARKDOWN_PREVIEW_BYTES,
  PREVIEW_MAX_BYTES,
  parseDelimited,
  readWorkbook,
  TEXT_PREVIEW_BYTES,
  textHead,
} from '@/lib/preview/file-preview-data.ts';
import { loadPreview } from '@/lib/preview/load-preview.ts';

describe('file reading models', () => {
  it('reads quoted CSV with newlines, escaped quotes, BOM and formula-looking text', () => {
    const sheet = parseDelimited('\uFEFFname,notes\r\n"Ada","line one\nline ""two"""\r\n=1+1,"a,b"\r\n');
    expect(sheet.rows.map(row => row.map(cell => cell.text))).toEqual([
      ['name', 'notes'],
      ['Ada', 'line one\nline "two"'],
      ['=1+1', 'a,b'],
    ]);
    expect(sheet.totalRows).toBe(3);
    expect(parseDelimited('a\tb\n1\t2', '\t').columns).toBe(2);
  });
  it('bounds wide and long previews while retaining the real row count', () => {
    expect(parseDelimited(Array.from({ length: 201 }, (_, n) => String(n)).join(','))).toMatchObject({
      columns: 200,
      truncated: true,
    });
    const sheet = parseDelimited('a\n'.repeat(5001));
    expect(sheet.rows).toHaveLength(5000);
    expect(sheet.totalRows).toBe(5001);
    expect(sheet.truncated).toBe(true);
    expect([0, 25, 26, 199].map(columnName)).toEqual(['A', 'Z', 'AA', 'GR']);
  });
  it('reads real XLSX tabs, merged cells, colors and cached formula results', async () => {
    const workbook = new ExcelJS.Workbook(),
      sheet = workbook.addWorksheet('Finance');
    sheet.addRows([
      ['Budget', null, 42],
      [2, 3, { formula: 'A2+B2', result: 5 }],
    ]);
    sheet.mergeCells('A1:B1');
    sheet.getCell('A1').font = { bold: true, color: { argb: 'FF123456' } };
    sheet.getCell('A1').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEEDDCC' } };
    workbook.addWorksheet('Second page').addRow(['Real sheet']);
    const bytes = Uint8Array.from(new Uint8Array(await workbook.xlsx.writeBuffer()));
    const result = await readWorkbook(bytes);
    expect(result.map(value => value.name)).toEqual(['Finance', 'Second page']);
    expect(result[0]!.rows[0]![0]).toMatchObject({
      text: 'Budget',
      bold: true,
      color: '#123456',
      background: '#EEDDCC',
      colspan: 2,
    });
    expect(result[0]!.rows[0]![1]!.skip).toBe(true);
    expect(result[0]!.rows[1]![2]!.text).toBe('5');
  });
});

describe('artifact resource and export coordinates', () => {
  it('resolves CSS dependencies to the document origin while rejecting active or credential-bearing URLs', () => {
    expect(artifactResource('../font.woff2', 'https://cdn.example.com/css/site.css')).toBe(
      'https://cdn.example.com/font.woff2',
    );
    expect(artifactResource('//cdn.example.com/a.css', '/work/index.html')).toBe('https://cdn.example.com/a.css');
    expect(artifactResource('./image.png', '/work/files/deck/index.html')).toBe('/work/files/deck/image.png');
    for (const value of ['javascript:alert(1)', 'https://user:pass@example.com/a', 'http://example.com/a'])
      expect(artifactResource(value, 'https://example.com/index.html')).toBeNull();
  });
});

describe('large files in the preview', () => {
  const textAsset = (name: string, text: string, size?: number): WorkspaceAsset => {
    const bytes = Buffer.from(text);
    return {
      path: `/work/files/${name}`,
      name,
      mime: 'text/plain',
      size: size ?? bytes.length,
      data: bytes.toString('base64'),
      kind: 'text',
    };
  };

  it('decodes only the first part of the text, cut on a whole character', () => {
    const data = Buffer.from('ab你好').toString('base64');
    expect(textHead(data, 100)).toEqual({ bytes: new Uint8Array(Buffer.from('ab你好')), truncated: false });
    // Byte 4 falls inside 你 (bytes 2–4): the cut moves back to its start.
    const head = textHead(data, 4);
    expect(head.truncated).toBe(true);
    expect(new TextDecoder('utf-8', { fatal: true }).decode(head.bytes)).toBe('ab');
    expect(assetSize({ size: 0, data })).toBe(8);
  });

  it('shows a long text file and Markdown file cut short with their size, and a long CSV without its partial row', async () => {
    const line = `${'x'.repeat(99)}\n`;
    const text = await loadPreview(textAsset('log.txt', line.repeat(11_000)));
    expect(text).toMatchObject({ type: 'text', truncated: true, size: 1_100_000 });
    expect(text.type === 'text' && text.text.length).toBe(TEXT_PREVIEW_BYTES);
    const markdown = await loadPreview(textAsset('notes.md', line.repeat(6000)));
    expect(markdown).toMatchObject({ type: 'markdown', truncated: true, path: '/work/files/notes.md' });
    expect(markdown.type === 'markdown' && markdown.text.length).toBe(MARKDOWN_PREVIEW_BYTES);
    const short = await loadPreview(textAsset('short.txt', 'hello'));
    expect(short).toMatchObject({ type: 'text', text: 'hello', truncated: false });
    const csv = await loadPreview(textAsset('rows.csv', 'a,b\n'.repeat(300_000)));
    expect(csv.type).toBe('sheets');
    if (csv.type === 'sheets') {
      expect(csv.sheets[0]!.truncated).toBe(true);
      expect(csv.sheets[0]!.rows.every(row => row.length === 2)).toBe(true);
    }
  });

  it('offers a file over the hard cap as a download only, without reading it', async () => {
    const huge = textAsset('scan.pdf', 'not really a pdf', PREVIEW_MAX_BYTES + 1);
    await expect(loadPreview({ ...huge, mime: 'application/pdf' })).resolves.toEqual({
      type: 'large',
      size: PREVIEW_MAX_BYTES + 1,
    });
  });
});
