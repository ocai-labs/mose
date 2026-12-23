import { t } from '@/lib/i18n.ts';

const MAX_ENTRIES = 10_000;
const MAX_TOTAL = 64 * 1024 * 1024;
const MAX_PART = 16 * 1024 * 1024;

/** Check the ZIP directory before an Office decoder allocates its contents. */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: one pass over the ZIP directory, every bound checked where the bytes are read
export function assertOfficeArchive(bytes: Uint8Array): void {
  function fail(message: string): never {
    throw new Error(t('Cannot preview the Office file: {reason}', { reason: message }));
  }
  if (bytes.length < 22 || bytes.length > MAX_TOTAL) fail(t('Invalid archive size.'));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = -1;
  for (let index = bytes.length - 22; index >= Math.max(0, bytes.length - 65_557); index--) {
    if (view.getUint32(index, true) === 0x06054b50 && index + 22 + view.getUint16(index + 20, true) === bytes.length) {
      end = index;
      break;
    }
  }
  if (end < 0) fail(t('Not a complete ZIP document.'));
  const count = view.getUint16(end + 10, true),
    size = view.getUint32(end + 12, true),
    start = view.getUint32(end + 16, true);
  if (view.getUint16(end + 4, true) || view.getUint16(end + 6, true) || view.getUint16(end + 8, true) !== count)
    fail(t('Multi-volume documents are not supported.'));
  if (count === 65_535 || size === 0xffffffff || start === 0xffffffff) fail(t('ZIP64 documents are not supported.'));
  if (count > MAX_ENTRIES || !count || start + size > end)
    fail(t('The file directory exceeds the limit or is damaged.'));
  const names = new Set<string>();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let offset = start,
    total = 0;
  for (let index = 0; index < count; index++) {
    if (offset + 46 > start + size || view.getUint32(offset, true) !== 0x02014b50)
      fail(t('The file directory is damaged.'));
    const flags = view.getUint16(offset + 8, true),
      method = view.getUint16(offset + 10, true);
    const packed = view.getUint32(offset + 20, true),
      unpacked = view.getUint32(offset + 24, true);
    const nameLength = view.getUint16(offset + 28, true),
      extraLength = view.getUint16(offset + 30, true),
      commentLength = view.getUint16(offset + 32, true);
    const local = view.getUint32(offset + 42, true),
      next = offset + 46 + nameLength + extraLength + commentLength;
    if (flags & 1 || flags & 64) fail(t('Encrypted documents are not supported.'));
    if (method !== 0 && method !== 8) fail(t('This compression format is not supported.'));
    if ([packed, unpacked, local].includes(0xffffffff)) fail(t('ZIP64 documents are not supported.'));
    total += unpacked;
    if (unpacked > MAX_PART || total > MAX_TOTAL)
      fail(t('Unpacked size exceeds the limit (16 MiB per file, 64 MiB in total).'));
    if (next > start + size || !nameLength || view.getUint16(offset + 34, true))
      fail(t('The file directory is damaged.'));
    let name: string;
    try {
      name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
    } catch {
      fail(t('Invalid file name encoding.'));
    }
    if (
      // biome-ignore lint/suspicious/noControlCharactersInRegex: rejects ZIP entry names containing NUL
      /^[/\\]|[\\:\u0000]/.test(name) ||
      name.split('/').some(part => part === '..' || part === '.') ||
      names.has(name)
    )
      fail(t('The document contains unsafe or duplicate paths.'));
    if (((view.getUint32(offset + 38, true) >>> 16) & 0xf000) === 0xa000)
      fail(t('The document contains symbolic links.'));
    names.add(name);
    for (let extra = offset + 46 + nameLength; extra < offset + 46 + nameLength + extraLength; ) {
      if (extra + 4 > offset + 46 + nameLength + extraLength) fail(t('The extra field is damaged.'));
      const tag = view.getUint16(extra, true),
        length = view.getUint16(extra + 2, true);
      if (tag === 1) fail(t('ZIP64 documents are not supported.'));
      extra += 4 + length;
      if (extra > offset + 46 + nameLength + extraLength) fail(t('The extra field is damaged.'));
    }
    if (local + 30 > start || view.getUint32(local, true) !== 0x04034b50)
      fail(t('A compressed data entry is damaged.'));
    const localFlags = view.getUint16(local + 6, true),
      localNameLength = view.getUint16(local + 26, true),
      localExtraLength = view.getUint16(local + 28, true);
    if (
      localFlags !== flags ||
      view.getUint16(local + 8, true) !== method ||
      local + 30 + localNameLength + localExtraLength + packed > start
    )
      fail(t('Invalid compressed data bounds.'));
    if (decoder.decode(bytes.subarray(local + 30, local + 30 + localNameLength)) !== name)
      fail(t('A file name does not match the directory.'));
    if (!(flags & 8) && (view.getUint32(local + 18, true) !== packed || view.getUint32(local + 22, true) !== unpacked))
      fail(t('A file size does not match the directory.'));
    offset = next;
  }
  if (offset !== start + size) fail(t('Invalid file directory length.'));
}

import type JSZip from 'jszip';
import type { JSZipObject } from 'jszip';

/** Check actual output as well as declared sizes before passing bytes to a decoder. */
export async function validateOfficeArchive(bytes: Uint8Array): Promise<void> {
  assertOfficeArchive(bytes);
  const { default: Zip } = await import('jszip');
  const archive = await Zip.loadAsync(bytes);
  let total = 0;
  for (const entry of Object.values(archive.files)) {
    if (entry.dir) continue;
    total += (await readOfficePart(entry)).length;
    if (total > MAX_TOTAL) throw new Error(t('The Office document unpacks to more than 64 MiB.'));
  }
}

export async function readOfficePart(entry: JSZipObject): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let size = 0;
    const stream = (
      entry as JSZipObject & { internalStream(type: 'uint8array'): JSZip.JSZipStreamHelper<Uint8Array> }
    ).internalStream('uint8array');
    stream
      .on('data', chunk => {
        size += chunk.length;
        if (size > MAX_PART) {
          stream.pause();
          reject(new Error(t('A file inside the Office document exceeds 16 MiB.')));
          return;
        }
        chunks.push(chunk);
      })
      .on('error', reject)
      .on('end', () => {
        const result = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          result.set(chunk, offset);
          offset += chunk.length;
        }
        resolve(result);
      })
      .resume();
  });
}
