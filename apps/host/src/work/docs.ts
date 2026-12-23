// The agent's long-form documents: one plain Markdown file per document in /work/documents, reached through the
// box's file service. The path is the document's id; title, update time and size come from the file itself, so a file
// that lands there another way is a document too. Nothing else is stored.
import type { DocContent, DocListing } from '@mose/protocol';
import type { IndexedDoc } from '../memory/search.ts';
import { type WorkFileEntry, WorkFileError, type WorkFiles } from './files.ts';
import { DOCS_DIR, pathIn } from './paths.ts';

export { DOCS_DIR };
export const MAX_DOC_CHARS = 200_000;
export const MAX_TITLE_CHARS = 120;
/** All documents together, in bytes, as the folder listing reports them. */
const MAX_TOTAL_BYTES = 50_000_000;
/** A file name's limit on Linux, `.md` included. */
const MAX_NAME_BYTES = 255;
/** `-2` … `-100` after a title that is taken. */
const MAX_SUFFIX = 100;
/** Bodies read at once while summarizing a listing. */
const SUMMARY_READS = 4;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters cannot be part of a file name
const CONTROL = /[\x00-\x1f\x7f]/u;

/** A refusal worded for the model and the page. */
export class DocError extends Error {}
const UNKNOWN = 'There is no such document.';

/** First line with real content, without Markdown markers; headings, tables, rules and code are skipped. */
export function docSummary(markdown: string): string {
  let fenced = false;
  for (const raw of markdown.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim();
    if (line.startsWith('```')) {
      fenced = !fenced;
      continue;
    }
    if (fenced || !line || /^#{1,6}\s/.test(line) || line.startsWith('|') || /^[\s:*_-]+$/.test(line)) continue;
    const text = line
      .replace(/^(?:[-*+]\s+|\d+[.)]\s+|>\s*)/, '')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/[*`]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (text) return text.slice(0, 160);
  }
  return '';
}

/** A title as doc_write takes it: whitespace collapsed, 1–120 characters. */
export function docTitle(title: string): string {
  const clean = title.replace(/\s+/g, ' ').trim();
  if (!clean || clean.length > MAX_TITLE_CHARS)
    throw new DocError(`The title must be 1–${MAX_TITLE_CHARS} characters.`);
  return clean;
}

/**
 * The file name for a title, `.md` included: characters a file name cannot hold become a dash (separators) or a space,
 * no leading dot, no trailing dot or space, and at most 255 bytes of UTF-8 with the suffix (`-2`) and `.md`, cut
 * between characters. Non-ASCII stays.
 */
export function docFileName(title: string, suffix = ''): string {
  let base = title
    .replace(/[/\\|]/gu, '-')
    .replace(/[:*?"<>%]/gu, ' ')
    .replace(new RegExp(CONTROL.source, 'gu'), ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .replace(/^[.\s]+/u, '');
  const budget = MAX_NAME_BYTES - Buffer.byteLength(`${suffix}.md`);
  if (Buffer.byteLength(base) > budget) {
    let bytes = 0;
    let cut = '';
    for (const char of base) {
      bytes += Buffer.byteLength(char);
      if (bytes > budget) break;
      cut += char;
    }
    base = cut;
  }
  base = base.replace(/[.\s]+$/u, '');
  if (!base) base = 'Untitled';
  // Harmless on Linux; avoids a file Windows cannot open if the folder is ever copied there.
  if (/^(?:con|prn|aux|nul|com\d|lpt\d)$/iu.test(base)) base = `${base}_`;
  return `${base}${suffix}.md`;
}

/** A name the documents folder lists as a document: `<something>.md`, no dot-name, nothing a path could abuse. */
export function isDocName(name: string): boolean {
  return (
    name.endsWith('.md') &&
    name.length > 3 &&
    !name.startsWith('.') &&
    !/[/\\]/u.test(name) &&
    !CONTROL.test(name) &&
    Buffer.byteLength(name) <= MAX_NAME_BYTES
  );
}

/** A document id: exactly a document file directly in /work/documents (and a valid /work path). */
export function isDocPath(id: unknown): id is string {
  const path = pathIn(DOCS_DIR, id);
  return path !== undefined && isDocName(path.slice(DOCS_DIR.length + 1));
}

const listingOf = (path: string, size: number, mtimeMs: number, summary: string): DocListing => ({
  docId: path,
  title: path.slice(DOCS_DIR.length + 1, -3),
  summary,
  updatedAt: new Date(mtimeMs).toISOString(),
  size,
});

/** A refusal (unknown document, a bad title) stays a DocError; the file service's own errors pass as they are. */
function notFound(error: unknown): never {
  if (error instanceof WorkFileError && (error.code === 'not_found' || error.code === 'forbidden'))
    throw new DocError(UNKNOWN);
  throw error;
}

/** /work/documents/<title>.md through the file service. */
export class DocStore {
  readonly #files: WorkFiles;
  /** Told of every document written here, with its text (the search index keeps up: memory/search.ts). */
  readonly #written = new Set<(doc: IndexedDoc, markdown: string) => void>();
  /** Summaries by path, valid while the file's mtime and size are the same. */
  readonly #summaries = new Map<string, { mtimeMs: number; size: number; summary: string }>();

  constructor(files: WorkFiles) {
    this.#files = files;
  }

  /**
   * Creates `<title>.md` (`-2`, `-3` … when taken) or, with docId, replaces that document's content. The file keeps
   * its name on update: the path is the id, and chat cards point at it.
   */
  async write(input: { title: string; markdown: string; docId?: string | undefined }): Promise<DocListing> {
    const title = docTitle(input.title);
    const markdown = input.markdown.replace(/\r\n?/g, '\n');
    if (!markdown.trim()) throw new DocError('The document is empty.');
    if (markdown.length > MAX_DOC_CHARS)
      throw new DocError(`The document is longer than ${MAX_DOC_CHARS} characters; shorten or split it.`);
    const bytes = Buffer.from(markdown, 'utf8');
    const target = input.docId === undefined ? undefined : await this.#existing(input.docId);
    const { entries } = await this.#files.list(DOCS_DIR);
    const total = entries.reduce((sum, entry) => sum + (`${DOCS_DIR}/${entry.name}` === target ? 0 : entry.size), 0);
    if (total + bytes.length > MAX_TOTAL_BYTES) throw new DocError('Document storage is full.');
    let path = target;
    let info: { size: number; mtimeMs: number } | undefined;
    if (path) info = await this.#files.write(path, bytes);
    else
      for (let n = 1; !info; n++) {
        if (n > MAX_SUFFIX) throw new DocError('Too many documents have this title; choose another title.');
        path = `${DOCS_DIR}/${docFileName(title, n === 1 ? '' : `-${n}`)}`;
        try {
          info = await this.#files.write(path, bytes, { expectedVersion: 'absent' });
        } catch (error) {
          if (!(error instanceof WorkFileError) || error.code !== 'exists') throw error;
        }
      }
    const summary = docSummary(markdown);
    this.#summaries.set(path!, { mtimeMs: info.mtimeMs, size: info.size, summary });
    const listing = listingOf(path!, info.size, info.mtimeMs, summary);
    for (const listener of this.#written)
      listener({ id: listing.docId, title: listing.title, updatedAt: listing.updatedAt }, markdown);
    return listing;
  }

  /** Calls `listener` after each document written here; returns the unsubscribe. */
  onWrite(listener: (doc: IndexedDoc, markdown: string) => void): () => void {
    this.#written.add(listener);
    return () => this.#written.delete(listener);
  }

  /** Every document's id (path), title and mtime, without reading them (the search index's reconcile). */
  async entries(): Promise<IndexedDoc[]> {
    const { entries } = await this.#files.list(DOCS_DIR);
    return entries
      .filter(entry => isDocPath(`${DOCS_DIR}/${entry.name}`))
      .map(entry => {
        const listing = listingOf(`${DOCS_DIR}/${entry.name}`, entry.size, entry.mtimeMs, '');
        return { id: listing.docId, title: listing.title, updatedAt: listing.updatedAt };
      });
  }

  /** A document's text by its id (path). */
  async read(docId: string): Promise<DocContent & { listing: DocListing }> {
    if (!isDocPath(docId)) throw new DocError(UNKNOWN);
    const content = await this.#files.read(docId).catch(notFound);
    const markdown = content.bytes.toString('utf8');
    const listing = listingOf(docId, content.size, content.mtimeMs, docSummary(markdown));
    this.#summaries.set(docId, { mtimeMs: content.mtimeMs, size: content.size, summary: listing.summary });
    return { docId, title: listing.title, updatedAt: listing.updatedAt, markdown, listing };
  }

  /**
   * Newest first, with summaries; at most `limit` documents. A body is read only when its file changed (path, mtime
   * and size) since its summary was made.
   */
  async list(limit = Number.POSITIVE_INFINITY): Promise<DocListing[]> {
    const { entries } = await this.#files.list(DOCS_DIR);
    const docs = entries.filter(entry => isDocPath(`${DOCS_DIR}/${entry.name}`));
    const live = new Set(docs.map(entry => `${DOCS_DIR}/${entry.name}`));
    for (const path of this.#summaries.keys()) if (!live.has(path)) this.#summaries.delete(path);
    const shown = docs.slice(0, limit);
    const listings: (DocListing | undefined)[] = new Array(shown.length);
    let next = 0;
    const worker = async () => {
      while (next < shown.length) {
        const index = next++;
        listings[index] = await this.#summarized(shown[index]!);
      }
    };
    await Promise.all(Array.from({ length: Math.min(SUMMARY_READS, shown.length) }, worker));
    return listings.filter((listing): listing is DocListing => listing !== undefined);
  }

  async #existing(docId: string): Promise<string> {
    if (!isDocPath(docId) || !(await this.#files.stat(docId).catch(notFound))) throw new DocError(UNKNOWN);
    return docId;
  }

  async #summarized(entry: WorkFileEntry): Promise<DocListing | undefined> {
    const path = `${DOCS_DIR}/${entry.name}`;
    const cached = this.#summaries.get(path);
    if (cached && cached.mtimeMs === entry.mtimeMs && cached.size === entry.size)
      return listingOf(path, entry.size, entry.mtimeMs, cached.summary);
    try {
      return (await this.read(path)).listing;
    } catch (error) {
      // Removed since the listing: left out. Unreadable (too large, not a plain file): listed without a summary.
      if (error instanceof DocError) return undefined;
      if (error instanceof WorkFileError && error.code === 'unavailable') throw error;
      return listingOf(path, entry.size, entry.mtimeMs, '');
    }
  }
}
