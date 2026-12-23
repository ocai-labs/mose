// Document and folder attachments, from the composer and Library → Upload. They go to the host as uploads
// (uploads.add), whose limits these mirror; the host checks everything again, including the content, so this only
// saves sending what would be refused. Any file type goes: PDF, Office and the plain text kinds are named, any other
// file is text or an opaque file, and a folder goes whole with its structure.
import { type ChatFile, MAX_FILES, type UploadFile, type UploadListing } from '@mose/protocol';
import { t } from '@/lib/i18n.ts';

/** Files or folders per message: the most a message can carry (chat.send's files). */
export { MAX_FILES };
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 30 * 1024 * 1024;
/** Files inside folders, across one message (a folder counts once toward MAX_FILES). */
export const MAX_FOLDER_FILES = 500;
/** What an attached file is: a named kind, plain text, an opaque file, or a folder. */
export type FileKind =
  | 'pdf'
  | 'docx'
  | 'xlsx'
  | 'pptx'
  | 'txt'
  | 'md'
  | 'csv'
  | 'tsv'
  | 'json'
  | 'text'
  | 'file'
  | 'folder';
/** Kinds named by their extension; the host checks their content against it. */
export const NAMED_KINDS: readonly FileKind[] = ['pdf', 'docx', 'xlsx', 'pptx', 'txt', 'md', 'csv', 'tsv', 'json'];
export const kindLabel: Record<FileKind, string> = {
  pdf: 'PDF',
  docx: 'Word',
  xlsx: 'Excel',
  pptx: 'PowerPoint',
  txt: t('Text'),
  md: 'Markdown',
  csv: 'CSV',
  tsv: 'TSV',
  json: 'JSON',
  text: t('Text file'),
  file: t('File'),
  folder: t('Folder'),
};
/** A sent file's kind as its card shows it: the upload's own kind when it is one of these, else an other file (an
 * uploaded picture, video or audio included). */
export const fileKindOf = (kind: string): FileKind => (Object.hasOwn(kindLabel, kind) ? (kind as FileKind) : 'file');

/** The extension in lower case when it is a plain one (letters and digits), else ''. */
const extensionOf = (name: string) => {
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  return /^[a-z0-9]{1,16}$/.test(ext) ? ext : '';
};
/** What an attachment is, as shown: its kind, an other file's extension ("TEX file"), or a folder and its file count. */
export function attachmentLabel(name: string, kind: FileKind, files?: number | undefined): string {
  if (kind === 'folder') return files === undefined ? kindLabel.folder : t('Folder · {count} files', { count: files });
  if (kind !== 'text' && kind !== 'file') return kindLabel[kind];
  const ext = extensionOf(name);
  return ext ? t('{ext} file', { ext: ext.toUpperCase() }) : kindLabel[kind];
}

/** A folder file as picked or dropped: its path below the folder and the file. */
export interface FolderEntry {
  path: string;
  file: File;
}
/** A folder as picked or dropped, its junk (version control, dependencies, OS files) already left out. */
export interface PickedFolder {
  name: string;
  files: FolderEntry[];
}
/** Folders and files a folder pick leaves out: version control, installed dependencies, and OS clutter. */
const SKIPPED_FOLDERS = new Set(['.git', '.svn', '.hg', 'node_modules', '__MACOSX']);
const SKIPPED_FILES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);
export const skippedInFolder = (path: string) => {
  const parts = path.split('/');
  return parts.slice(0, -1).some(part => SKIPPED_FOLDERS.has(part)) || SKIPPED_FILES.has(parts.at(-1) ?? '');
};

/** The folders a folder pick holds, from each file's webkitRelativePath ("<folder>/<sub>/<name>"). */
export function pickedFolders(files: readonly File[]): PickedFolder[] {
  const folders = new Map<string, PickedFolder>();
  for (const file of files) {
    const [top, ...rest] = (file.webkitRelativePath || file.name).split('/');
    const path = rest.join('/');
    if (!top || !path || skippedInFolder(path)) continue;
    const folder = folders.get(top) ?? { name: top, files: [] };
    folders.set(top, folder);
    folder.files.push({ path, file });
  }
  return [...folders.values()];
}

/** Every file below a dropped folder, read through the browser's file-system entries. */
async function walk(dir: FileSystemDirectoryEntry, prefix: string, into: FolderEntry[]): Promise<void> {
  const reader = dir.createReader();
  // readEntries gives a batch at a time (100 in Chrome) until an empty one.
  for (;;) {
    const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
    if (!batch.length) return;
    for (const entry of batch) await take(entry, prefix ? `${prefix}/${entry.name}` : entry.name, into);
  }
}

/** One entry of a dropped folder: a subfolder walked, a file kept; junk left out. */
async function take(entry: FileSystemEntry, path: string, into: FolderEntry[]): Promise<void> {
  if (entry.isDirectory) {
    if (!SKIPPED_FOLDERS.has(entry.name)) await walk(entry as FileSystemDirectoryEntry, path, into);
  } else if (!SKIPPED_FILES.has(entry.name)) {
    const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
    into.push({ path, file });
  }
}

/**
 * What a drop carries: its files, and its folders walked in full. The entries are taken before the first await, as
 * the browser empties the DataTransfer once the drop event returns.
 */
export async function droppedItems(data: DataTransfer): Promise<{ files: File[]; folders: PickedFolder[] }> {
  const entries = [...data.items].map(item => ({ entry: item.webkitGetAsEntry?.(), file: item.getAsFile() }));
  if (!entries.some(({ entry }) => entry?.isDirectory)) return { files: [...data.files], folders: [] };
  const files: File[] = [];
  const folders: PickedFolder[] = [];
  for (const { entry, file } of entries) {
    if (entry?.isDirectory) {
      const folder: PickedFolder = { name: entry.name, files: [] };
      await walk(entry as FileSystemDirectoryEntry, '', folder.files);
      folders.push(folder);
    } else if (file) files.push(file);
  }
  return { files, folders };
}

/** A document or folder waiting to go up; a folder's files are in `members`, and `data` is unused. */
export interface PendingFile {
  id: number;
  name: string;
  /** The file's bytes as base64. */
  data: string;
  size: number;
  kind: FileKind;
  members?: { path: string; data: string }[];
}
/** What the composer has taken so far (attached or still being read): size, and a folder's file count. */
export interface TakenFile {
  size: number;
  files?: number;
}

/** A limit as people say it: 20 MB, not 20.0 MB. */
export const sizeLimit = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MB`;

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** The named kind by extension, or undefined (any other file is text or an opaque file, by its content). */
export function fileKind(name: string): FileKind | undefined {
  const ext = extensionOf(name);
  return NAMED_KINDS.includes(ext as FileKind) ? (ext as FileKind) : undefined;
}

/** The words for empty files: the name for one, the count for several. */
export const emptyFilesMessage = (names: readonly string[]) =>
  names.length === 1
    ? t("Couldn't attach an empty file: {name}", { name: names[0]! })
    : t("Couldn't attach {count} empty files.", { count: names.length });

function fileProblem(file: { name: string; size: number }, count: number, total: number): string {
  // These two are worded "Couldn't …"; the others state the limit.
  if (file.size === 0) return emptyFilesMessage([file.name]);
  if (file.size > MAX_FILE_BYTES)
    return t("Couldn't upload. File size is limited to {size}.", { size: sizeLimit(MAX_FILE_BYTES) });
  if (count >= MAX_FILES) return t('Attach up to {count} files', { count: MAX_FILES });
  if (total + file.size > MAX_TOTAL_BYTES)
    return t('Attachments cannot exceed {size} in total', { size: formatSize(MAX_TOTAL_BYTES) });
  return '';
}

/**
 * Which of `incoming` fit next to what is already attached (count, per-file and total size), in order, and the first
 * reason one did not ('' when all fit).
 */
export function checkFiles(attached: readonly TakenFile[], incoming: readonly { name: string; size: number }[]) {
  const accepted: number[] = [];
  // Several empty files in one pick are one message.
  const empty = incoming.filter(file => file.size === 0).map(file => file.name);
  let error = '',
    count = attached.length,
    total = attached.reduce((sum, file) => sum + file.size, 0);
  incoming.forEach((file, index) => {
    const problem = fileProblem(file, count, total);
    if (problem) {
      error ||= file.size === 0 ? emptyFilesMessage(empty) : problem;
      return;
    }
    accepted.push(index);
    count++;
    total += file.size;
  });
  return { accepted, error };
}

/** Why a folder cannot join what is already attached, or '' when it fits. Its files may be empty; it may not. */
export function checkFolder(
  attached: readonly TakenFile[],
  folder: { name: string; files: { file: { size: number } }[] },
) {
  if (!folder.files.length) return t('The folder {name} has no files to send', { name: folder.name });
  if (attached.length >= MAX_FILES) return t('Attach up to {count} files', { count: MAX_FILES });
  const inFolders = attached.reduce((sum, file) => sum + (file.files ?? 0), 0);
  if (inFolders + folder.files.length > MAX_FOLDER_FILES)
    return t('Folders can hold up to {count} files', { count: MAX_FOLDER_FILES });
  if (folder.files.some(({ file }) => file.size > MAX_FILE_BYTES))
    return t("Couldn't upload. File size is limited to {size}.", { size: sizeLimit(MAX_FILE_BYTES) });
  const total = attached.reduce((sum, file) => sum + file.size, 0) + folderSize(folder);
  if (total > MAX_TOTAL_BYTES)
    return t('Attachments cannot exceed {size} in total', { size: formatSize(MAX_TOTAL_BYTES) });
  return '';
}
export const folderSize = (folder: { files: { file: { size: number } }[] }) =>
  folder.files.reduce((sum, { file }) => sum + file.size, 0);

/** The file's bytes as base64, in chunks so large files do not overflow the call stack. */
export async function toBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** Text by content: no NUL bytes outside a UTF-16 byte-order mark, and valid UTF-8 or UTF-16 (the host decides again). */
const looksText = (bytes: Uint8Array) => {
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) return true;
  if (bytes.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
};

export async function prepareFile(file: File, id: number): Promise<PendingFile> {
  const read = () =>
    file.arrayBuffer().catch(() => {
      throw new Error(t('Cannot read {name}', { name: file.name }));
    });
  const kind = fileKind(file.name) ?? (looksText(new Uint8Array(await read())) ? 'text' : 'file');
  const data = await toBase64(file).catch(() => {
    throw new Error(t('Cannot read {name}', { name: file.name }));
  });
  return { id, name: file.name, size: file.size, kind, data };
}

/** A folder read for sending: every file's bytes as base64 under its path. */
export async function prepareFolder(folder: PickedFolder, id: number): Promise<PendingFile> {
  const members = await Promise.all(
    folder.files.map(async ({ path, file }) => ({
      path,
      data: await toBase64(file).catch(() => {
        throw new Error(t('Cannot read {name}', { name: `${folder.name}/${path}` }));
      }),
    })),
  );
  return { id, name: folder.name, size: folderSize(folder), kind: 'folder', data: '', members };
}

/** What goes on the wire: a file as its name and bytes, a folder as its files with their paths. */
export const wireFiles = (files: readonly PendingFile[]): UploadFile[] =>
  files.flatMap(({ name, data, members }) =>
    members
      ? members.map(member => ({
          name: member.path.split('/').pop() ?? member.path,
          data: member.data,
          path: `${name}/${member.path}`,
        }))
      : [{ name, data }],
  );

/**
 * The uploads a message's files became, by reference (chat.send's files): uploads.add names them in the order the
 * files were sent, so each file or folder takes the one at its place (its name as the host cleaned it). undefined when
 * they do not pair up (one missing, or a file where a folder was): the message then does not go without a file.
 */
export function uploadedFiles(sent: readonly PendingFile[], added: readonly UploadListing[]): ChatFile[] | undefined {
  if (added.length !== sent.length) return undefined;
  if (sent.some((file, index) => (file.kind === 'folder') !== (added[index]!.kind === 'folder'))) return undefined;
  return added.map(({ path, name, kind, size, files: count }) => ({
    path,
    name,
    kind,
    ...(size === undefined ? {} : { size }),
    ...(count === undefined ? {} : { files: count }),
  }));
}
