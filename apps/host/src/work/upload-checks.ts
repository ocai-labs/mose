// What a page sends as uploads, checked before anything reaches the box. The page is untrusted: every file is checked
// here (size, name, and for the named kinds type by extension AND content). A picture is known by its first bytes; a
// file of any other type is taken as text when its content is text, else as an opaque file; a folder keeps its
// structure (its files are not checked by type: a project holds all kinds).
import { MAX_FILES, type UploadFile } from '@mose/protocol';
import { MAX_FOLDER_FILES, MAX_FOLDER_PATH } from './upload-index.ts';

export { MAX_FILES, MAX_FOLDER_FILES };
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 30 * 1024 * 1024;
/** Base64 characters of the largest single file. */
export const MAX_FILE_BASE64 = Math.ceil(MAX_FILE_BYTES / 3) * 4;
/** How many folders deep a folder's file may be. */
const MAX_FOLDER_DEPTH = 32;
const MAX_NAME = 120;
const MAX_SAFE_NAME_BYTES = 80;

/** A refusal worded for the page (it reaches it as an `input` error). */
export class UploadRefusal extends Error {}

/** Kinds named by their extension, whose content must match it. */
export const NAMED_KINDS = ['pdf', 'docx', 'xlsx', 'pptx', 'txt', 'md', 'csv', 'tsv', 'json'] as const;
/** Pictures, known by their first bytes (the page's Library lists these under Images). */
export const IMAGE_KINDS = ['png', 'jpeg', 'webp', 'gif'] as const;
type NamedKind = (typeof NAMED_KINDS)[number];
type ImageKind = (typeof IMAGE_KINDS)[number];
/** text: any other extension with text content; file: anything else, kept as sent; folder: a folder with its files. */
export type FileKind = NamedKind | ImageKind | 'text' | 'file' | 'folder';
/** The kinds whose content is text: small ones are put into the turn itself. */
export const TEXT_KINDS: ReadonlySet<string> = new Set(['txt', 'md', 'csv', 'tsv', 'json', 'text']);
const KIND_LABELS: Record<string, string> = {
  pdf: 'PDF',
  docx: 'Word',
  xlsx: 'Excel',
  pptx: 'PowerPoint',
  txt: 'Text',
  md: 'Markdown',
  csv: 'CSV',
  tsv: 'TSV',
  json: 'JSON',
  png: 'PNG image',
  jpeg: 'JPEG image',
  webp: 'WebP image',
  gif: 'GIF image',
  text: 'Text file',
  file: 'File',
  folder: 'Folder',
};

/** A file inside an uploaded folder: its path below the folder ('/'-separated, checked by folderPath). */
export interface FolderMember {
  path: string;
  bytes: Buffer;
}
/** A file (or, with `members`, a folder) the host accepted from the page, not yet in the box. */
export interface IncomingFile {
  name: string;
  /** A safe name for the box (safeFileName). */
  safeName: string;
  kind: FileKind;
  size: number;
  bytes: Buffer;
  members?: FolderMember[];
}

/** The extension in lower case when it is a plain one (letters and digits), else ''. */
export function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  return /^[a-z0-9]{1,16}$/.test(ext) ? ext : '';
}

/** What a file is, as people and the model read it: its kind, or for other files its extension ("TEX file"). */
export function kindLabel(name: string, kind: string): string {
  if (kind !== 'text' && kind !== 'file') return KIND_LABELS[kind] ?? 'File';
  const ext = extensionOf(name);
  return ext ? `${ext.toUpperCase()} file` : KIND_LABELS[kind]!;
}

export const formatSize = (bytes: number) =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024
      ? `${(bytes / 1024).toFixed(1)} KB`
      : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

const ascii = (bytes: Buffer, text: string) => bytes.indexOf(Buffer.from(text, 'latin1')) >= 0;
const zip = (bytes: Buffer, folder: string) =>
  bytes.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])) &&
  ascii(bytes, '[Content_Types].xml') &&
  ascii(bytes, folder);
const ole = (bytes: Buffer) =>
  bytes.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]));

/** The picture type by its first bytes (PNG, JPEG, GIF, WebP), or undefined. */
export function imageKindOf(bytes: Buffer): ImageKind | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (bytes.subarray(0, 4).toString('latin1') === 'GIF8') return 'gif';
  if (bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP')
    return 'webp';
  return undefined;
}

/** undefined: binary (NUL bytes without a UTF-16 byte-order mark). */
export function textEncoding(bytes: Buffer): 'utf-8' | 'utf-16' | 'unknown' | undefined {
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) return 'utf-16';
  if (bytes.includes(0)) return undefined;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return 'utf-8';
  } catch {
    return 'unknown';
  }
}

/** Content check per named kind: PDF header, an OOXML zip with its part folder, or text. */
export function sniff(kind: NamedKind, bytes: Buffer): boolean {
  switch (kind) {
    case 'pdf':
      return bytes.subarray(0, 1024).indexOf('%PDF-', 0, 'latin1') >= 0;
    case 'docx':
      return zip(bytes, 'word/');
    case 'xlsx':
      return zip(bytes, 'xl/');
    case 'pptx':
      return zip(bytes, 'ppt/');
    default:
      return textEncoding(bytes) !== undefined;
  }
}

/** The name as shown: last path part only, no control or bidi characters, at most 120 characters with its extension kept. */
export function displayName(raw: string): string {
  const base = raw.normalize('NFC').split(/[\\/]/).pop() ?? '';
  const clean = base
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  if (clean.length <= MAX_NAME) return clean;
  const dot = clean.lastIndexOf('.');
  const ext = dot > 0 && clean.length - dot <= 10 ? clean.slice(dot) : '';
  return `${clean.slice(0, MAX_NAME - ext.length)}${ext}`;
}

/**
 * File-system name for the box: letters, digits, `.`, `_` and `-` only, no leading dot, at most 80 bytes, ending in
 * `ext` (the checked kind, or a plain extension; '' for none, when the whole name is the stem).
 */
export function safeFileName(name: string, ext: string): string {
  const dot = name.lastIndexOf('.');
  let stem = (ext && dot > 0 ? name.slice(0, dot) : name)
    .replace(/[^\p{L}\p{M}\p{N}._-]+/gu, '_')
    .replace(/_+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '');
  const limit = MAX_SAFE_NAME_BYTES - (ext ? ext.length + 1 : 0);
  while (Buffer.byteLength(stem) > limit) stem = [...stem].slice(0, -1).join('');
  stem = stem.replace(/[._-]+$/g, '') || (ext ? 'file' : 'folder');
  return ext ? `${stem}.${ext}` : stem;
}

/**
 * A folder file's path as the page sent it ("<folder>/<sub>/<name>"), split into the folder and the path below it.
 * Names keep their spelling (a LaTeX project refers to its files by name); only control and format characters go,
 * and `.`/`..` parts, backslashes as separators and paths too long or too deep are refused.
 */
export function folderPath(raw: string): { folder: string; path: string } {
  const parts = raw
    .normalize('NFC')
    .split(/[\\/]/)
    .map(part => part.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ''))
    .filter(part => part !== '' && part !== '.');
  if (
    raw.length > MAX_FOLDER_PATH ||
    parts.length < 2 ||
    parts.length > MAX_FOLDER_DEPTH + 1 ||
    parts.some(part => part === '..' || Buffer.byteLength(part) > 255)
  )
    throw new UploadRefusal(`Invalid path in folder: “${raw.slice(0, 200)}”.`);
  return { folder: parts[0]!, path: parts.slice(1).join('/') };
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** A sent file's bytes from its base64, with the size limit. */
function decodeFile(data: string, name: string): Buffer {
  const tooLarge = () => new UploadRefusal(`“${name}” is larger than ${formatSize(MAX_FILE_BYTES)}.`);
  if (data.length > MAX_FILE_BASE64) throw tooLarge();
  if (data.length % 4 !== 0 || !BASE64.test(data)) throw new UploadRefusal(`Invalid data for “${name}”.`);
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length > MAX_FILE_BYTES) throw tooLarge();
  return bytes;
}

/** One file: a named kind whose content must match, a picture by its bytes, else text or an opaque file. */
function singleFile(name: string, bytes: Buffer): IncomingFile {
  if (!bytes.length) throw new UploadRefusal(`“${name}” is empty.`);
  const ext = extensionOf(name);
  let kind: FileKind;
  if ((NAMED_KINDS as readonly string[]).includes(ext)) {
    kind = ext as NamedKind;
    if (!sniff(kind, bytes))
      throw new UploadRefusal(
        ole(bytes) && !TEXT_KINDS.has(kind)
          ? `“${name}” is an old or encrypted Office file. Save it as an unencrypted .docx, .xlsx, .pptx or PDF and upload it again.`
          : `The contents of “${name}” do not match the .${kind} file type.`,
      );
  } else {
    const encoding = textEncoding(bytes);
    kind = imageKindOf(bytes) ?? (encoding === 'utf-8' || encoding === 'utf-16' ? 'text' : 'file');
  }
  const safeName = safeFileName(name, kind === 'text' || kind === 'file' ? ext : kind);
  return { name, safeName, kind, size: bytes.length, bytes };
}

/**
 * The files a page sent (uploads.add), checked; throws an UploadRefusal the page can show. A file sent with a `path`
 * ("<folder>/<sub>/<name>") belongs to that folder: the folder is one upload, and its files may be empty.
 */
export function parseUploads(value: readonly UploadFile[]): IncomingFile[] {
  if (!value.length) throw new UploadRefusal('There is nothing to upload.');
  if (value.length > MAX_FILES + MAX_FOLDER_FILES)
    throw new UploadRefusal(`Folders can hold up to ${MAX_FOLDER_FILES} files.`);
  const taken: IncomingFile[] = [];
  const folders = new Map<string, IncomingFile & { members: FolderMember[] }>();
  let total = 0;
  let inFolders = 0;
  const room = () => {
    if (taken.length >= MAX_FILES) throw new UploadRefusal(`Upload up to ${MAX_FILES} files at once.`);
  };
  for (const file of value) {
    if (file.path !== undefined) {
      const { folder: top, path } = folderPath(file.path);
      const bytes = decodeFile(file.data, path);
      let folder = folders.get(top);
      if (!folder) {
        room();
        const name = displayName(top);
        folder = {
          name,
          safeName: safeFileName(name, ''),
          kind: 'folder',
          size: 0,
          bytes: Buffer.alloc(0),
          members: [],
        };
        folders.set(top, folder);
        taken.push(folder);
      }
      if (++inFolders > MAX_FOLDER_FILES) throw new UploadRefusal(`Folders can hold up to ${MAX_FOLDER_FILES} files.`);
      if (folder.members.some(member => member.path === path))
        throw new UploadRefusal(`“${path}” is in the folder twice.`);
      folder.members.push({ path, bytes });
      folder.size += bytes.length;
      total += bytes.length;
    } else {
      const name = displayName(file.name.slice(0, 1000));
      if (!name || name === '.' || name === '..') throw new UploadRefusal('A file is missing its name.');
      room();
      const bytes = decodeFile(file.data, name);
      taken.push(singleFile(name, bytes));
      total += bytes.length;
    }
    if (total > MAX_TOTAL_BYTES)
      throw new UploadRefusal(`Uploads cannot exceed ${formatSize(MAX_TOTAL_BYTES)} in total.`);
  }
  return taken;
}
