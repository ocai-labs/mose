// The user's uploads: files and folders saved into the box's /work volume under /work/uploads/<local date>/<id>-<name>,
// and listed by the upload index. They come from the Library (uploads.add) or the composer, which uploads first and
// then sends the message with the files by reference (chat.send's files). A message's files are taken only when the
// index lists them (and they are not deleted): the page cannot point the agent at any other path, and their names and
// kinds come from the index, never from the page. The agent gets each file's path, type and size in its turn input;
// small UTF-8 text files are put there whole, and pictures and PDFs go to the model as the files themselves
// (chat/media.ts). Images sent with a message (chat.send `images`, chat-images.ts) are saved here too, and listed once
// the message is taken.
import { randomBytes } from 'node:crypto';
import { type ChatFile, MAX_FILES, type UploadFile, type UploadListing } from '@mose/protocol';
import type { FilePart } from 'ai';
import { IMAGE_TOKENS, mediaPart, mediaTypeOf, PDF_PAGE_TOKENS, pdfTokens } from '../chat/media.ts';
import type { AttachedFiles, SentImage } from '../chat/turn-input.ts';
import { localDate } from '../shared/time.ts';
import { type IncomingImage, thumbnail } from './chat-images.ts';
import { WorkFileError, type WorkFiles } from './files.ts';
import { childPath, UPLOADS_DIR, uploadPath } from './paths.ts';
import {
  displayName,
  formatSize,
  type IncomingFile,
  kindLabel,
  parseUploads,
  TEXT_KINDS,
  textEncoding,
  UploadRefusal,
} from './upload-checks.ts';
import { LIBRARY, type UploadIndex, type UploadRecord } from './upload-index.ts';

/** A UTF-8 text file up to this many characters is put into the turn whole (and at most INLINE_TOTAL per message). */
export const INLINE_CHARS = 4000;
export const INLINE_TOTAL = 8000;
/** A folder's files listed in the turn input, at most. */
const NOTE_LISTING = 60;
export const ATTACHMENT_NOTE = '[Attachments] The user attached';

export interface UploadsOptions {
  files: WorkFiles;
  index: UploadIndex;
  now?: () => Date;
  log?: (line: string) => void;
}

/** Images saved for a message, not listed until it is taken (keepImages) or removed if it is not (dropImages). */
export interface SavedImages {
  images: SentImage[];
  records: UploadRecord[];
}

const chatFile = (record: UploadRecord): ChatFile => ({
  path: record.path,
  name: record.name,
  kind: record.kind,
  ...(record.size !== undefined ? { size: record.size } : {}),
  ...(record.files !== undefined ? { files: record.files } : {}),
});

export class Uploads {
  readonly #files: WorkFiles;
  readonly #index: UploadIndex;
  readonly #now: () => Date;
  readonly #log: (line: string) => void;

  constructor(options: UploadsOptions) {
    this.#files = options.files;
    this.#index = options.index;
    this.#now = options.now ?? (() => new Date());
    this.#log = options.log ?? (() => {});
  }

  /** Every upload, deleted ones included, newest first. */
  list(): UploadListing[] {
    return this.#index.all();
  }

  /**
   * Checks and saves what the page sent; the whole list after, and the paths of the uploads made, in the order they
   * were sent (a folder once, where its first file was), so the page finds them whatever names they now show. Throws an
   * UploadRefusal the page can show.
   */
  async add(sent: readonly UploadFile[]): Promise<{ uploads: UploadListing[]; added: string[] }> {
    const incoming = parseUploads(sent);
    const paths = await this.#write(incoming);
    const at = this.#now().toISOString();
    this.#index.add(
      incoming.map((file, index) => ({
        path: paths[index]!,
        name: file.name,
        kind: file.kind,
        size: file.size,
        uploadedAt: at,
        conversation: LIBRARY,
        ...(file.members
          ? {
              files: file.members.length,
              members: file.members.map(member => ({ path: member.path, size: member.bytes.length })),
            }
          : {}),
      })),
    );
    return { uploads: this.list(), added: paths };
  }

  /**
   * Saves the images a message carries (checked by chat-images.ts) and makes their thumbnails; nothing is listed until
   * the message is taken. Throws an UploadRefusal the page can show.
   */
  async saveImages(incoming: readonly IncomingImage[]): Promise<SavedImages> {
    const thumbs = await Promise.all(incoming.map(image => thumbnail(image.bytes)));
    const paths = await this.#write(incoming.map(image => ({ ...image, size: image.bytes.length })));
    const at = this.#now().toISOString();
    const images = incoming.map((image, index) => ({
      thumb: thumbs[index]!,
      path: paths[index]!,
      name: image.name,
      mediaType: mediaTypeOf(image.kind)!,
    }));
    const records = incoming.map((image, index) => ({
      path: paths[index]!,
      name: image.name,
      kind: image.kind,
      size: image.bytes.length,
      uploadedAt: at,
      conversation: LIBRARY,
    }));
    return { images, records };
  }

  /** The message with these images was taken in `conversation`: the Library lists them as its uploads. */
  keepImages(saved: SavedImages, conversation: string): void {
    this.#index.add(saved.records.map(record => ({ ...record, conversation })));
  }

  /** The message with these images was refused: their files go. */
  async dropImages(saved: SavedImages): Promise<void> {
    for (const record of saved.records) await this.#files.remove(record.path).catch(() => {});
  }

  /** The name the Library shows; the file in the box keeps its own. */
  rename(path: string, name: string): UploadListing[] {
    const shown = displayName(name);
    if (!shown || shown === '.' || shown === '..') throw new UploadRefusal('Enter a name.');
    if (!this.#index.update(path, { name: shown })) throw new UploadRefusal('That file is no longer in the Library.');
    return this.list();
  }

  /** Removes the file (or a folder's files) from the box and marks it deleted; already gone in the box is fine. */
  async remove(path: string): Promise<UploadListing[]> {
    const record = this.#index.get(path);
    if (!record || record.deletedAt) throw new UploadRefusal('That file is no longer in the Library.');
    try {
      // A folder recorded without its list: the files directly in it (the file service lists no subfolders).
      const targets =
        record.kind !== 'folder'
          ? [record.path]
          : record.members
            ? record.members.map(member => childPath(record.path, member.path))
            : (await this.#files.list(record.path)).entries.map(entry => childPath(record.path, entry.name));
      for (const target of targets)
        await this.#files.remove(target).catch((error: unknown) => {
          if (!(error instanceof WorkFileError && error.code === 'not_found')) throw error;
        });
    } catch (error) {
      this.#log(`[uploads] could not delete an upload: ${error instanceof WorkFileError ? error.code : 'error'}`);
      throw new UploadRefusal('Could not delete the file. Try again shortly.');
    }
    this.#index.markDeleted(path, this.#now());
    return this.list();
  }

  /**
   * A message's files: each must be a live upload in the index (named by its path; at most MAX_FILES, each once).
   * Nothing is recorded until the message is taken (claim). Throws an UploadRefusal the page can show.
   */
  async attach(sent: readonly ChatFile[]): Promise<AttachedFiles> {
    if (sent.length > MAX_FILES) throw new UploadRefusal(`Attach up to ${MAX_FILES} files.`);
    const records: UploadRecord[] = [];
    for (const file of sent) {
      const record = uploadPath(file.path) ? this.#index.get(file.path) : undefined;
      if (!record || record.deletedAt)
        throw new UploadRefusal(`“${displayName(file.name)}” is no longer in the Library. Upload it again.`);
      if (!records.includes(record)) records.push(record);
    }
    const texts = await this.#inlineTexts(records);
    const media = await this.#media(records);
    return {
      files: records.map(chatFile),
      note: attachmentNote(records, texts, new Set(media.keys())),
      media: [...media.values()],
    };
  }

  /** A message with these files was taken in `conversation`: an upload first sent there from the Library is its own. */
  claim(files: readonly ChatFile[], conversation: string): void {
    for (const file of files)
      if (this.#index.get(file.path)?.conversation === LIBRARY) this.#index.update(file.path, { conversation });
  }

  /** The small UTF-8 text files' text, by path, within INLINE_TOTAL; a file that cannot be read is left out. */
  async #inlineTexts(records: readonly UploadRecord[]): Promise<Map<string, string>> {
    const texts = new Map<string, string>();
    let budget = INLINE_TOTAL;
    for (const record of records) {
      if (!TEXT_KINDS.has(record.kind) || record.size === undefined || record.size > INLINE_CHARS * 4) continue;
      try {
        const { bytes } = await this.#files.read(record.path);
        if (textEncoding(bytes) !== 'utf-8') continue;
        const text = bytes.toString('utf8').replace(/^﻿/, '');
        if (text.length > INLINE_CHARS || text.length > budget) continue;
        texts.set(record.path, text);
        budget -= text.length;
      } catch (error) {
        this.#log(
          `[uploads] could not read an upload for the turn: ${error instanceof WorkFileError ? error.code : 'error'}`,
        );
      }
    }
    return texts;
  }

  /**
   * The pictures and PDFs among the files, by path, as the model is shown them. A PDF is read to count its pages for
   * the context budget; one that cannot be read is estimated by its size.
   */
  async #media(records: readonly UploadRecord[]): Promise<Map<string, FilePart>> {
    const media = new Map<string, FilePart>();
    for (const record of records) {
      const mediaType = mediaTypeOf(record.kind);
      if (!mediaType) continue;
      let tokens = IMAGE_TOKENS;
      if (record.kind === 'pdf')
        try {
          tokens = pdfTokens((await this.#files.read(record.path)).bytes);
        } catch (error) {
          this.#log(
            `[uploads] could not read a PDF to size it: ${error instanceof WorkFileError ? error.code : 'error'}`,
          );
          tokens = Math.max(1, Math.ceil((record.size ?? 0) / 100_000)) * PDF_PAGE_TOKENS;
        }
      media.set(record.path, mediaPart({ path: record.path, name: record.name, mediaType, tokens }));
    }
    return media;
  }

  /** Writes every file (a folder: its files) with a random prefix; a failed batch takes back what it wrote. */
  async #write(files: readonly Pick<IncomingFile, 'safeName' | 'bytes' | 'members'>[]): Promise<string[]> {
    const dir = `${UPLOADS_DIR}/${localDate(this.#now())}`;
    const written: string[] = [];
    const placed: string[] = [];
    const put = async (path: string, bytes: Buffer) => {
      await this.#files.write(path, bytes, { expectedVersion: 'absent' });
      placed.push(path);
    };
    try {
      for (const file of files) {
        const target = () => `${dir}/${randomBytes(4).toString('hex')}-${file.safeName}`;
        const members = file.members;
        // The first write creates the file (or the folder); a random prefix already taken gets one more try.
        const first = members?.length
          ? (at: string) => put(childPath(at, members[0]!.path), members[0]!.bytes)
          : (at: string) => put(at, file.bytes);
        let path = target();
        try {
          await first(path);
        } catch (error) {
          if (!(error instanceof WorkFileError && error.code === 'exists')) throw error;
          path = target();
          await first(path);
        }
        for (const member of members?.slice(1) ?? []) await put(childPath(path, member.path), member.bytes);
        written.push(path);
      }
    } catch (error) {
      const code = error instanceof WorkFileError ? error.code : 'invalid_path';
      this.#log(`[uploads] could not write file ${written.length + 1} of ${files.length}: ${code}`);
      for (const path of placed) await this.#files.remove(path).catch(() => {});
      throw new UploadRefusal(
        code === 'unavailable'
          ? 'The files could not be saved: the workspace cannot be reached right now. Try again shortly.'
          : code === 'invalid_path'
            ? 'The files could not be saved: a name inside a folder is not allowed.'
            : 'The files could not be saved. Try again shortly.',
      );
    }
    return written;
  }
}

/**
 * The text the agent gets with a message's files: where each one is, what it is, and the small text files whole;
 * `shown`: the pictures and PDFs that follow the note as files the model reads itself. The names come from the index
 * (the user may have renamed one); the path is the file in the box.
 */
export function attachmentNote(
  records: readonly UploadRecord[],
  texts: ReadonlyMap<string, string>,
  shown: ReadonlySet<string> = new Set(),
): string {
  const quote = (name: string) => name.replace(/"/g, "'");
  const lines = [
    `${ATTACHMENT_NOTE} ${records.length} ${records.length === 1 ? 'file' : 'files'} to this message. ${records.length === 1 ? 'It is' : 'They are'} saved in the workspace:`,
  ];
  for (const record of records) {
    const count = record.kind === 'folder' ? `, ${record.files ?? record.members?.length ?? 0} files` : '';
    const size = record.size !== undefined ? `, ${formatSize(record.size)}` : '';
    const whole = texts.has(record.path) ? ', full text below' : shown.has(record.path) ? ', attached below' : '';
    lines.push(`- ${record.name} (${kindLabel(record.path, record.kind)}${count}${size}${whole}): ${record.path}`);
  }
  for (const folder of records.filter(record => record.kind === 'folder' && record.members?.length)) {
    const listing = folder.members!.map(member => member.path);
    lines.push(`Files in ${folder.name}:`, ...listing.slice(0, NOTE_LISTING).map(path => `  ${path}`));
    if (listing.length > NOTE_LISTING) lines.push(`  … and ${listing.length - NOTE_LISTING} more`);
  }
  if (shown.size)
    lines.push('The images and PDFs marked "attached below" are included with this message: look at them directly.');
  if (records.some(record => !texts.has(record.path) && !shown.has(record.path)))
    lines.push(
      'The other files are not included with this message: open them at their paths with shell_run when the answer needs their content.',
    );
  lines.push('Uploaded files are the user’s originals: never change or delete them.');
  for (const record of records) {
    const text = texts.get(record.path);
    if (text !== undefined)
      lines.push('', `<file name="${quote(record.name)}" path="${record.path}">`, text, '</file>');
  }
  return lines.join('\n');
}

/** One line per file for a new context window, so the agent still knows where the files are. */
export const attachmentLines = (files: readonly ChatFile[]): string =>
  files.map(file => `[Attached file: ${file.name} (${kindLabel(file.path, file.kind)}) ${file.path}]`).join('\n');
