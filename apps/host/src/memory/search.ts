// memory_search: SQLite FTS5 over memory files and the chat's own messages, scored BM25 × age decay (memory files
// do not decay; journal, chat and documents halve every 30 days). The index is derived and rebuilt at start. The
// documents in /work/documents are indexed too, for the page's search (⌘K) only: memory_search never sees them.
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { withoutBreaks } from '@mose/protocol/reply-breaks';
import type { MemoryStore } from './store.ts';

/** 'document' rows are /work/documents files (itemId = the document's path); only callers that ask get them. */
export type MemorySource = 'memory' | 'journal' | 'chat' | 'document';
/** Without `sources`: memory, journal and chat (the agent's memory_search never sees documents). */
const DEFAULT_SOURCES: readonly MemorySource[] = ['memory', 'journal', 'chat'];
/** What the index keeps of one document: its first characters and chunks (documents may be up to 200k). */
export const MAX_INDEXED_DOC_CHARS = 60_000;
export const MAX_INDEXED_DOC_CHUNKS = 400;
/** A document as the index keeps it: id is its path in /work/documents, updatedAt its mtime. */
export interface IndexedDoc {
  id: string;
  title: string;
  updatedAt: string;
}
/** The part of DocStore the index reads. */
export interface DocSource {
  entries(): Promise<IndexedDoc[]>;
  read(id: string): Promise<{ markdown: string }>;
}
export interface SearchResult {
  source: MemorySource;
  path?: string;
  itemId?: string;
  date?: string;
  snippet: string;
  score: number;
}
interface Row {
  id: number;
  source: MemorySource;
  path: string | null;
  item_id: string | null;
  date: string | null;
  text: string;
  rank?: number;
}

/** Headings and paragraphs or bullets are the units; a journal splits at headings. */
export function memoryChunks(text: string, journal = false): string[] {
  if (journal)
    return text
      .split(/(?=^#{1,6}\s)/mu)
      .map(chunk => chunk.trim())
      .filter(Boolean);
  let heading = '';
  const chunks: string[] = [];
  for (const block of text.split(/\r?\n/u)) {
    const line = block.trim();
    if (!line || line.startsWith('<!--')) continue;
    if (/^#{1,6}\s/u.test(line)) {
      heading = line;
      chunks.push(line);
    } else chunks.push(heading ? `${heading}\n${line}` : line);
  }
  return chunks;
}

export class MemorySearch {
  readonly #db: DatabaseSync;
  readonly #store: MemoryStore;
  readonly #now: () => number;
  readonly tokenizer: 'trigram' | 'unicode61';

  constructor(file: string, store: MemoryStore, now: () => number = Date.now) {
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
    this.#db = new DatabaseSync(file);
    this.#store = store;
    this.#now = now;
    let tokenizer: 'trigram' | 'unicode61' = 'unicode61';
    try {
      this.#db.exec("CREATE VIRTUAL TABLE temp.probe USING fts5(text, tokenize='trigram'); DROP TABLE temp.probe;");
      tokenizer = 'trigram';
    } catch {
      /* without trigram, LIKE covers short and CJK queries */
    }
    this.tokenizer = tokenizer;
    // Chat and document chunks stay across restarts (syncDocuments reconciles the documents); memory files are re-read,
    // since they may have been edited meanwhile.
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS chunks (
        id INTEGER PRIMARY KEY, source TEXT NOT NULL, path TEXT, item_id TEXT, date TEXT, text TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS chunks_path ON chunks(path);
      CREATE INDEX IF NOT EXISTS chunks_item ON chunks(item_id);
      CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(text, content='chunks', content_rowid='id', tokenize='${tokenizer}');
      CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN INSERT INTO fts(rowid,text) VALUES (new.id,new.text); END;
      CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN INSERT INTO fts(fts,rowid,text) VALUES ('delete',old.id,old.text); END;
      DELETE FROM chunks WHERE source NOT IN ('chat', 'document');
    `);
    for (const path of store.list()) this.updateFile(path);
  }

  updateFile(path: string): void {
    const text = this.#store.read(path);
    this.#db.prepare('DELETE FROM chunks WHERE path = ?').run(path);
    const journal = path.startsWith('journal/');
    const date = journal ? /(\d{4}-\d{2}-\d{2})\.md$/u.exec(path)?.[1] : undefined;
    const insert = this.#db.prepare('INSERT INTO chunks (source, path, item_id, date, text) VALUES (?, ?, NULL, ?, ?)');
    for (const chunk of memoryChunks(text, journal))
      insert.run(journal ? 'journal' : 'memory', path, date ?? null, chunk);
  }

  /** A user or agent message of the chat (replaces what was indexed for the item), message breaks read as paragraph
   * breaks (packages/protocol reply-breaks.ts). */
  indexMessage(itemId: string, message: string, at: string): void {
    const text = withoutBreaks(message);
    this.#db.prepare("DELETE FROM chunks WHERE source = 'chat' AND item_id = ?").run(itemId);
    if (text.trim())
      this.#db
        .prepare("INSERT INTO chunks (source, path, item_id, date, text) VALUES ('chat', NULL, ?, ?, ?)")
        .run(itemId, at, text);
  }

  /** One document's title and (bounded) text; replaces what was indexed for it before. */
  updateDocument(doc: IndexedDoc, markdown: string): void {
    this.removeDocument(doc.id);
    const chunks = [`# ${doc.title}`, ...memoryChunks(markdown.slice(0, MAX_INDEXED_DOC_CHARS))].slice(
      0,
      MAX_INDEXED_DOC_CHUNKS,
    );
    const insert = this.#db.prepare(
      "INSERT INTO chunks (source, path, item_id, date, text) VALUES ('document', NULL, ?, ?, ?)",
    );
    for (const chunk of chunks) insert.run(doc.id, doc.updatedAt, chunk);
  }

  removeDocument(id: string): void {
    this.#db.prepare("DELETE FROM chunks WHERE source = 'document' AND item_id = ?").run(id);
  }

  /**
   * Reconciles the index with the documents folder by path and mtime: reads and reindexes only what is new or changed
   * since it was indexed, and drops what is gone. A failed listing throws and changes nothing.
   */
  async syncDocuments(docs: DocSource): Promise<number> {
    // Taken before the listing: a document written meanwhile (indexed by its write) is never dropped as gone.
    const indexed = new Map(
      (
        this.#db
          .prepare("SELECT item_id, MAX(date) AS date FROM chunks WHERE source = 'document' GROUP BY item_id")
          .all() as { item_id: string; date: string }[]
      ).map(row => [row.item_id, row.date]),
    );
    const entries = await docs.entries();
    let changed = 0;
    for (const meta of entries) {
      const seen = indexed.get(meta.id);
      indexed.delete(meta.id);
      if (seen === meta.updatedAt) continue;
      try {
        const { markdown } = await docs.read(meta.id);
        this.updateDocument(meta, markdown);
        changed++;
      } catch {
        /* An unreadable document stays out of the index. */
      }
    }
    for (const id of indexed.keys()) {
      this.removeDocument(id);
      changed++;
    }
    return changed;
  }

  search(
    query: string,
    { limit = 8, sources = DEFAULT_SOURCES }: { limit?: number; sources?: readonly MemorySource[] } = {},
  ): SearchResult[] {
    query = query.trim();
    if (!query || limit <= 0) return [];
    const words = query.split(/\s+/u);
    const match = words.map(word => `"${word.replace(/"/gu, '""')}"`).join(' AND ');
    const byId = new Map<number, Row>();
    try {
      for (const row of this.#db
        .prepare('SELECT c.*, bm25(fts) AS rank FROM fts JOIN chunks c ON c.id = fts.rowid WHERE fts MATCH ?')
        .all(match) as unknown as Row[])
        byId.set(row.id, row);
    } catch {
      /* a query FTS cannot parse falls through to LIKE */
    }
    if (words.some(word => [...word].length < 3) || (this.tokenizer === 'unicode61' && /[㐀-鿿]/u.test(query))) {
      const patterns = words.map(word => `%${word.replace(/[\\%_]/gu, char => `\\${char}`)}%`);
      const conditions = words.map(() => "text LIKE ? ESCAPE '\\'").join(' AND ');
      for (const row of this.#db
        .prepare(`SELECT * FROM chunks WHERE ${conditions}`)
        .all(...patterns) as unknown as Row[])
        if (!byId.has(row.id)) byId.set(row.id, { ...row, rank: -0.000001 });
    }
    const now = this.#now();
    return [...byId.values()]
      .filter(row => sources.includes(row.source))
      .map(row => {
        const age = row.date ? Math.max(0, now - Date.parse(row.date)) / 86_400_000 : 0;
        const decay = row.source === 'memory' ? 1 : 2 ** (-age / 30);
        const start = Math.max(0, row.text.toLocaleLowerCase().indexOf(words[0]!.toLocaleLowerCase()) - 80);
        return {
          source: row.source,
          ...(row.path ? { path: row.path } : {}),
          ...(row.item_id ? { itemId: row.item_id } : {}),
          ...(row.date ? { date: row.date } : {}),
          snippet: row.text.slice(start, start + 320),
          score: Math.max(1e-12, -(row.rank ?? -0.000001)) * decay,
        };
      })
      .sort((a, b) => b.score - a.score || (b.date ?? '').localeCompare(a.date ?? ''))
      .slice(0, limit);
  }

  close() {
    this.#db.close();
  }
}
