import { describe, expect, it } from 'vitest';
import {
  attachmentLabel,
  checkFiles,
  checkFolder,
  fileKind,
  formatSize,
  MAX_FILE_BYTES,
  MAX_FOLDER_FILES,
  MAX_TOTAL_BYTES,
  pickedFolders,
  prepareFile,
  prepareFolder,
  skippedInFolder,
  toBase64,
  wireFiles,
} from '@/lib/chat/attachments.ts';

const MB = 1024 * 1024;

describe('composer attachments', () => {
  it('knows the named kinds by extension', () => {
    expect(['a.pdf', 'b.DOCX', 'c.xlsx', 'd.pptx', 'e.txt', 'f.md', 'g.csv', 'h.tsv', 'i.json'].map(fileKind)).toEqual([
      'pdf',
      'docx',
      'xlsx',
      'pptx',
      'txt',
      'md',
      'csv',
      'tsv',
      'json',
    ]);
    expect(['a.doc', 'b.exe', 'pdf', '.pdf', 'c.png'].map(fileKind)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(attachmentLabel('letter.tex', 'text')).toBe('TEX file');
    expect(attachmentLabel('blob', 'file')).toBe('File');
    expect(attachmentLabel('letter', 'folder', 12)).toBe('Folder · 12 files');
  });

  it('prechecks count, per-file and total size before reading anything, for any type', () => {
    expect(
      checkFiles(
        [],
        [
          { name: 'a.pdf', size: 10 },
          { name: 'b.tex', size: 1 },
          { name: 'c', size: 2 },
        ],
      ),
    ).toEqual({ accepted: [0, 1, 2], error: '' });
    expect(checkFiles([], [{ name: 'big.pdf', size: MAX_FILE_BYTES + 1 }]).error).toBe(
      "Couldn't upload. File size is limited to 20 MB.",
    );
    expect(checkFiles([], [{ name: 'e.txt', size: 0 }]).error).toBe("Couldn't attach an empty file: e.txt");
    expect(
      checkFiles(
        [],
        [
          { name: 'a.txt', size: 0 },
          { name: 'b.md', size: 0 },
          { name: 'c.txt', size: 3 },
        ],
      ),
    ).toEqual({ accepted: [2], error: "Couldn't attach 2 empty files." });
    expect(
      checkFiles(Array(4).fill({ size: 1 }), [
        { name: 'a.txt', size: 1 },
        { name: 'b.txt', size: 1 },
      ]),
    ).toEqual({ accepted: [0], error: 'Attach up to 5 files' });
    expect(
      checkFiles(
        [{ size: 15 * MB }],
        [
          { name: 'a.pdf', size: 16 * MB },
          { name: 'b.txt', size: 10 },
        ],
      ),
    ).toEqual({ accepted: [1], error: `Attachments cannot exceed ${formatSize(MAX_TOTAL_BYTES)} in total` });
    expect(checkFiles([], [{ name: 'a.md', size: 3 }])).toEqual({ accepted: [0], error: '' });
  });

  it('accepts exactly at each limit and refuses one past it', () => {
    // A file of exactly the per-file limit fits; one byte more does not.
    expect(checkFiles([], [{ name: 'a.pdf', size: MAX_FILE_BYTES }])).toEqual({ accepted: [0], error: '' });
    // Five files fit; the sixth in the same pick is refused, the first five kept.
    const six = Array.from({ length: 6 }, (_, index) => ({ name: `f${index}.txt`, size: 1 }));
    expect(checkFiles([], six)).toEqual({ accepted: [0, 1, 2, 3, 4], error: 'Attach up to 5 files' });
    // The total may reach the limit exactly.
    expect(checkFiles([{ size: 10 * MB }], [{ name: 'a.pdf', size: 20 * MB }])).toEqual({ accepted: [0], error: '' });
    expect(checkFiles([{ size: 10 * MB }], [{ name: 'a.pdf', size: 20 * MB + 1 }]).accepted).toEqual([]);
    // Any name goes: with no extension, or only a dot-name.
    expect(checkFiles([], [{ name: 'REPORT.PDF', size: 1 }]).accepted).toEqual([0]);
    expect(checkFiles([], [{ name: 'notes', size: 1 }]).accepted).toEqual([0]);
    expect(checkFiles([], [{ name: '.latexmkrc', size: 1 }]).accepted).toEqual([0]);
    // Only the first problem is reported, even when several files fail for different reasons.
    expect(
      checkFiles(
        [],
        [
          { name: 'e.txt', size: 0 },
          { name: 'x.exe', size: 1 },
        ],
      ).error,
    ).toBe("Couldn't attach an empty file: e.txt");
  });

  it('formats sizes', () => {
    expect([12, 2048, 3 * MB + MB / 2].map(formatSize)).toEqual(['12 B', '2.0 KB', '3.5 MB']);
  });

  it('reads a file as base64, including large ones', async () => {
    expect(await toBase64(new Blob(['Café 🚀']))).toBe(Buffer.from('Café 🚀').toString('base64'));
    const big = Buffer.alloc(200_000, 7);
    expect(await toBase64(new Blob([big]))).toBe(big.toString('base64'));
    const pending = await prepareFile(new File(['a,b'], 'data.csv'), 3);
    expect(pending).toEqual({
      id: 3,
      name: 'data.csv',
      size: 3,
      kind: 'csv',
      data: Buffer.from('a,b').toString('base64'),
    });
    expect(await prepareFile(new File(['documentclass{letter}'], 'letter.tex'), 4)).toMatchObject({ kind: 'text' });
    expect(await prepareFile(new File([new Uint8Array([0x4d, 0x5a, 0, 1])], 'x.exe'), 5)).toMatchObject({
      kind: 'file',
      size: 4,
    });
  });

  it('takes a picked folder whole, leaving out version control and OS clutter', async () => {
    const at = (path: string, body = 'x') => {
      const file = new File([body], path.split('/').pop()!);
      Object.defineProperty(file, 'webkitRelativePath', { value: path });
      return file;
    };
    const [folder, ...rest] = pickedFolders([
      at('letter/main.tex', 'main'),
      at('letter/sections/body.tex', 'body'),
      at('letter/.git/HEAD'),
      at('letter/.DS_Store'),
      at('letter/node_modules/x/index.js'),
    ]);
    expect(rest).toEqual([]);
    expect(folder!.name).toBe('letter');
    expect(folder!.files.map(entry => entry.path)).toEqual(['main.tex', 'sections/body.tex']);
    expect(skippedInFolder('a/__MACOSX/b')).toBe(true);
    expect(skippedInFolder('figures/git.png')).toBe(false);

    const pending = await prepareFolder(folder!, 7);
    expect(pending).toMatchObject({ id: 7, name: 'letter', kind: 'folder', size: 8 });
    expect(wireFiles([pending, { id: 8, name: 'a.txt', size: 1, kind: 'txt', data: 'eA==' }])).toEqual([
      { name: 'main.tex', data: Buffer.from('main').toString('base64'), path: 'letter/main.tex' },
      { name: 'body.tex', data: Buffer.from('body').toString('base64'), path: 'letter/sections/body.tex' },
      { name: 'a.txt', data: 'eA==' },
    ]);
  });

  it('prechecks a folder: not empty, one attachment slot, its file count and sizes', () => {
    const folder = (count: number, size = 1) => ({
      name: 'f',
      files: Array.from({ length: count }, () => ({ file: { size } })),
    });
    expect(checkFolder([], folder(3))).toBe('');
    expect(checkFolder([], folder(0))).toBe('The folder f has no files to send');
    expect(checkFolder(Array(5).fill({ size: 1 }), folder(1))).toBe('Attach up to 5 files');
    expect(checkFolder([{ size: 1, files: MAX_FOLDER_FILES - 1 }], folder(2))).toBe(
      `Folders can hold up to ${MAX_FOLDER_FILES} files`,
    );
    expect(checkFolder([], folder(1, MAX_FILE_BYTES + 1))).toContain('File size is limited');
    expect(checkFolder([{ size: 20 * MB }], folder(2, 6 * MB))).toContain('cannot exceed');
  });
});
