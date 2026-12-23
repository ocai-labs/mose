// The host's record of every conversation (the host owns context): the main chat and the topics. For each,
// two views of the same history:
// - items: what pages show (packages/protocol chat.ts), upserted by id, ordered by first insert;
// - messages: what the model is sent (AI SDK ModelMessages), appended one whole step at a time, so a host that stops
//   mid-turn leaves a history that ends at a step boundary.
// Turns (with whether they used the browser) and inputs not yet delivered to the model are recorded too, so a restart
// can close both consistently. Here as well: scheduled reminders and tasks and their runs (ScheduleRepo), the feed of
// every conversation's Activity (FeedRepo), the delegated tasks with their workers' histories (`tasks`) and the user's
// messages across conversations (`userMessages`). A Conversation sees only its own rows, through forConversation(id).
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type ActivityNote, type ChatItem, MAIN, type TurnOutcome } from '@mose/protocol';
import type { ModelMessage, UserModelMessage } from 'ai';
import { FEED_TABLE, feedTable } from '../review/feed-table.ts';
import type { FeedEntry, FeedRepo } from '../review/types.ts';
import { SCHEDULE_TABLES, scheduleTable } from '../schedules/schedule-table.ts';
import type { Schedule, ScheduleRepo, ScheduleRun } from '../schedules/types.ts';
import { TASK_TABLE, taskTable } from '../tasks/task-table.ts';
import type { TaskRepo } from '../tasks/types.ts';
import { ConversationStore } from './conversation-store.ts';
import type { TurnOrigin } from './host-turn.ts';
import { type UserMessages, userMessages } from './user-messages.ts';

export { ConversationStore };

export interface TurnRecord {
  id: string;
  status: 'running' | TurnOutcome;
  startedAt: string;
  endedAt?: string;
  detail?: string;
}

/** A user message the host accepted that the model has not received yet (sent mid-turn, or queued for a turn). */
export interface PendingInput {
  id: string;
  turnId: string;
  message: UserModelMessage;
  /** The host turn it starts (a queued scheduled run); absent for the user's inputs. */
  origin?: TurnOrigin;
}

/** Where a topic's title came from: its first message, the hidden title call, or the user. */
export type TitleSource = 'message' | 'generated' | 'user';

export interface ConversationRecord {
  id: string;
  kind: 'main' | 'topic';
  title: string;
  titleSource: TitleSource;
  createdAt: string;
  updatedAt: string;
  pinned: boolean;
  archived: boolean;
  unread: boolean;
}

export const PAGE = 50;
/** Bumped when the tables change; a file of another version is copied (backup) and then rebuilt empty (no migrations). */
const SCHEMA_VERSION = 5;
/** The tables that hold a conversation's rows: deleting a topic empties them of its rows. */
const TOPIC_TABLES = 'items messages turns pending_inputs meta schedules schedule_runs feed delegated_tasks'.split(' ');

type ConversationRow = {
  id: string;
  kind: 'main' | 'topic';
  title: string;
  title_source: TitleSource;
  created_at: string;
  updated_at: string;
  pinned: number;
  archived: number;
  unread: number;
};

const record = (row: ConversationRow): ConversationRecord => ({
  id: row.id,
  kind: row.kind,
  title: row.title,
  titleSource: row.title_source,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  pinned: row.pinned === 1,
  archived: row.archived === 1,
  unread: row.unread === 1,
});

export class TranscriptStore implements ScheduleRepo, FeedRepo {
  readonly #db: DatabaseSync;
  readonly #schedules: ScheduleRepo;
  readonly #feed: FeedRepo;
  readonly tasks: TaskRepo;
  readonly userMessages: UserMessages;
  /** Where a file of another version was copied before it was emptied. */
  readonly backup: string | undefined;

  constructor(file: string) {
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.#db = new DatabaseSync(file);
    this.#db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
    const version = (this.#db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    if (version !== SCHEMA_VERSION) {
      // A copy that fails throws: the file stays as it is.
      this.backup = this.#backUp(file, version);
      this.#db.exec(`
        DROP TABLE IF EXISTS items; DROP TABLE IF EXISTS messages; DROP TABLE IF EXISTS turns;
        DROP TABLE IF EXISTS pending_inputs; DROP TABLE IF EXISTS meta; DROP TABLE IF EXISTS conversations;
        DROP TABLE IF EXISTS schedules; DROP TABLE IF EXISTS schedule_runs; DROP TABLE IF EXISTS feed;
        DROP TABLE IF EXISTS delegated_tasks;
        PRAGMA user_version = ${SCHEMA_VERSION};
      `);
    }
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, title_source TEXT NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0, unread INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS items (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, conversation_id TEXT NOT NULL, turn_id TEXT,
        kind TEXT NOT NULL, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS items_by_conversation ON items (conversation_id, seq);
      CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL, turn_id TEXT, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS messages_by_conversation ON messages (conversation_id, seq);
      CREATE TABLE IF NOT EXISTS turns (
        id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, status TEXT NOT NULL, started_at TEXT NOT NULL,
        ended_at TEXT, detail TEXT, browser_used INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS pending_inputs (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, conversation_id TEXT NOT NULL,
        turn_id TEXT NOT NULL, json TEXT NOT NULL, origin TEXT);
      CREATE TABLE IF NOT EXISTS meta (
        conversation_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (conversation_id, key));
      ${SCHEDULE_TABLES}
      ${FEED_TABLE}
      ${TASK_TABLE}
    `);
    this.#schedules = scheduleTable(this.#db, run => this.transaction(run));
    this.#feed = feedTable(this.#db);
    this.tasks = taskTable(this.#db);
    this.userMessages = userMessages(this.#db);
    const now = new Date().toISOString();
    this.#db
      .prepare(
        `INSERT OR IGNORE INTO conversations (id, kind, title, title_source, created_at, updated_at)
         VALUES (?, 'main', '', 'message', ?, ?)`,
      )
      .run(MAIN, now, now);
  }

  /** Copies the whole file next to it, readable by its owner only; undefined when there is nothing to keep. */
  #backUp(file: string, version: number): string | undefined {
    if (file === ':memory:' || !this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table'").get())
      return undefined;
    const copy = `${file}.v${version}-${new Date().toISOString().replace(/[:.]/g, '-')}.bak`;
    this.#db.prepare('VACUUM INTO ?').run(copy);
    chmodSync(copy, 0o600);
    return copy;
  }

  close() {
    this.#db.close();
  }

  transaction<T>(run: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const value = run();
      this.#db.exec('COMMIT');
      return value;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  /** One conversation's history, as a Conversation reads and writes it. */
  forConversation(id: string): ConversationStore {
    return new ConversationStore(this, id);
  }

  // Conversations --------------------------------------------------------------------------------------------

  conversations(): ConversationRecord[] {
    return (this.#db.prepare('SELECT * FROM conversations ORDER BY created_at').all() as ConversationRow[]).map(record);
  }

  conversation(id: string): ConversationRecord | undefined {
    const row = this.#db.prepare('SELECT * FROM conversations WHERE id = ?').get(id) as ConversationRow | undefined;
    return row ? record(row) : undefined;
  }

  createTopic(id: string, title: string, at = new Date()): ConversationRecord {
    const when = at.toISOString();
    this.#db
      .prepare(
        `INSERT INTO conversations (id, kind, title, title_source, created_at, updated_at)
         VALUES (?, 'topic', ?, 'message', ?, ?)`,
      )
      .run(id, title, when, when);
    return this.conversation(id)!;
  }

  updateConversation(
    id: string,
    change: Partial<Pick<ConversationRecord, 'title' | 'titleSource' | 'updatedAt' | 'pinned' | 'archived' | 'unread'>>,
  ): void {
    const columns: [string, string | number][] = [];
    if (change.title !== undefined) columns.push(['title', change.title]);
    if (change.titleSource !== undefined) columns.push(['title_source', change.titleSource]);
    if (change.updatedAt !== undefined) columns.push(['updated_at', change.updatedAt]);
    if (change.pinned !== undefined) columns.push(['pinned', change.pinned ? 1 : 0]);
    if (change.archived !== undefined) columns.push(['archived', change.archived ? 1 : 0]);
    if (change.unread !== undefined) columns.push(['unread', change.unread ? 1 : 0]);
    if (!columns.length) return;
    this.#db
      .prepare(`UPDATE conversations SET ${columns.map(([column]) => `${column} = ?`).join(', ')} WHERE id = ?`)
      .run(...columns.map(([, value]) => value), id);
  }

  /** A topic and its whole history, with its schedules and their runs, and its feed entries. */
  deleteConversation(id: string): void {
    this.transaction(() => {
      for (const table of TOPIC_TABLES) this.#db.prepare(`DELETE FROM ${table} WHERE conversation_id = ?`).run(id);
      this.#db.prepare('DELETE FROM conversations WHERE id = ?').run(id);
    });
  }

  // Items ----------------------------------------------------------------------------------------------------

  upsertItem(conversation: string, item: ChatItem): void {
    const turnId = 'turnId' in item ? (item.turnId ?? null) : null;
    this.#db
      .prepare(
        `INSERT INTO items (id, conversation_id, turn_id, kind, json) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET turn_id = excluded.turn_id, kind = excluded.kind, json = excluded.json`,
      )
      .run(item.id, conversation, turnId, item.kind, JSON.stringify(item));
  }

  item(conversation: string, id: string): ChatItem | undefined {
    const row = this.#db.prepare('SELECT json FROM items WHERE id = ? AND conversation_id = ?').get(id, conversation) as
      | { json: string }
      | undefined;
    return row ? (JSON.parse(row.json) as ChatItem) : undefined;
  }

  /** The conversation an item is in (item ids are unique across conversations); undefined when it is gone. */
  itemConversation(id: string): string | undefined {
    return (
      this.#db.prepare('SELECT conversation_id FROM items WHERE id = ?').get(id) as
        | { conversation_id: string }
        | undefined
    )?.conversation_id;
  }

  hasItem(conversation: string, id: string): boolean {
    return (
      this.#db.prepare('SELECT 1 FROM items WHERE id = ? AND conversation_id = ?').get(id, conversation) !== undefined
    );
  }

  deleteItems(conversation: string, ids: readonly string[]): void {
    const remove = this.#db.prepare('DELETE FROM items WHERE id = ? AND conversation_id = ?');
    for (const id of ids) remove.run(id, conversation);
  }

  itemSeq(conversation: string, id: string): number | undefined {
    return (
      this.#db.prepare('SELECT seq FROM items WHERE id = ? AND conversation_id = ?').get(id, conversation) as
        | { seq: number }
        | undefined
    )?.seq;
  }

  /** Moves the items (in this order) after every other item: each keeps its id and content, with a new seq. */
  moveItemsToEnd(conversation: string, ids: readonly string[]): void {
    const read = this.#db.prepare('SELECT turn_id, kind, json FROM items WHERE id = ? AND conversation_id = ?');
    const remove = this.#db.prepare('DELETE FROM items WHERE id = ? AND conversation_id = ?');
    const insert = this.#db.prepare(
      'INSERT INTO items (id, conversation_id, turn_id, kind, json) VALUES (?, ?, ?, ?, ?)',
    );
    for (const id of ids) {
      const row = read.get(id, conversation) as { turn_id: string | null; kind: string; json: string } | undefined;
      if (!row) continue;
      remove.run(id, conversation);
      insert.run(id, conversation, row.turn_id, row.kind, row.json);
    }
  }

  itemsAfter(conversation: string, seq: number): { seq: number; item: ChatItem }[] {
    return (
      this.#db
        .prepare('SELECT seq, json FROM items WHERE conversation_id = ? AND seq > ? ORDER BY seq')
        .all(conversation, seq) as { seq: number; json: string }[]
    ).map(row => ({ seq: row.seq, item: JSON.parse(row.json) as ChatItem }));
  }

  page(conversation: string, before?: string, limit = PAGE): { items: ChatItem[]; more: boolean } {
    const anchor = before ? this.itemSeq(conversation, before) : undefined;
    if (before && anchor === undefined) return { items: [], more: false };
    const rows = this.#db
      .prepare('SELECT json FROM items WHERE conversation_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?')
      .all(conversation, anchor ?? Number.MAX_SAFE_INTEGER, limit + 1) as { json: string }[];
    const more = rows.length > limit;
    return {
      items: rows
        .slice(0, limit)
        .reverse()
        .map(row => JSON.parse(row.json) as ChatItem),
      more,
    };
  }

  openItems(conversation: string): Extract<ChatItem, { kind: 'agent' | 'tool' | 'request' }>[] {
    return (
      this.#db
        .prepare("SELECT json FROM items WHERE conversation_id = ? AND kind IN ('agent', 'tool', 'request')")
        .all(conversation) as { json: string }[]
    )
      .map(row => JSON.parse(row.json) as Extract<ChatItem, { kind: 'agent' | 'tool' | 'request' }>)
      .filter(item => (item.kind === 'request' ? item.status === 'pending' : !item.done));
  }

  // Model messages -------------------------------------------------------------------------------------------

  appendMessages(conversation: string, turnId: string | undefined, messages: ModelMessage[]): void {
    const insert = this.#db.prepare('INSERT INTO messages (conversation_id, turn_id, json) VALUES (?, ?, ?)');
    for (const message of messages) insert.run(conversation, turnId ?? null, JSON.stringify(message));
  }

  messages(conversation: string): ModelMessage[] {
    return (
      this.#db.prepare('SELECT json FROM messages WHERE conversation_id = ? ORDER BY seq').all(conversation) as {
        json: string;
      }[]
    ).map(row => JSON.parse(row.json) as ModelMessage);
  }

  messagesFrom(conversation: string, seq: number): ModelMessage[] {
    return (
      this.#db
        .prepare('SELECT json FROM messages WHERE conversation_id = ? AND seq >= ? ORDER BY seq')
        .all(conversation, seq) as { json: string }[]
    ).map(row => JSON.parse(row.json) as ModelMessage);
  }

  lastMessageSeq(conversation: string): number {
    return (
      (
        this.#db.prepare('SELECT MAX(seq) AS seq FROM messages WHERE conversation_id = ?').get(conversation) as {
          seq: number | null;
        }
      ).seq ?? 0
    );
  }

  // Turns (ids are unique across conversations) --------------------------------------------------------------

  beginTurn(conversation: string, id: string, at = new Date()): void {
    this.#db
      .prepare("INSERT INTO turns (id, conversation_id, status, started_at) VALUES (?, ?, 'running', ?)")
      .run(id, conversation, at.toISOString());
  }

  endTurn(id: string, outcome: TurnOutcome, detail?: string, at = new Date()): void {
    this.#db
      .prepare('UPDATE turns SET status = ?, ended_at = ?, detail = ? WHERE id = ?')
      .run(outcome, at.toISOString(), detail ?? null, id);
  }

  /**
   * Deletes a turn: its model messages, its chat items and its record (a scheduled run that found nothing new).
   * Runs in its own transaction, so it is not called inside one.
   */
  deleteTurn(conversation: string, turnId: string): void {
    this.transaction(() => {
      for (const table of ['messages', 'items', 'turns'])
        this.#db
          .prepare(`DELETE FROM ${table} WHERE conversation_id = ? AND ${table === 'turns' ? 'id' : 'turn_id'} = ?`)
          .run(conversation, turnId);
    });
  }

  markBrowserUsed(id: string): void {
    this.#db.prepare('UPDATE turns SET browser_used = 1 WHERE id = ?').run(id);
  }

  browserTurns(conversation: string): Set<string> {
    return new Set(
      (
        this.#db.prepare('SELECT id FROM turns WHERE conversation_id = ? AND browser_used = 1').all(conversation) as {
          id: string;
        }[]
      ).map(row => row.id),
    );
  }

  /** Whether the turn began (a pending input of a turn that never began was waiting for a slot). */
  hasTurn(id: string): boolean {
    return this.#db.prepare('SELECT 1 FROM turns WHERE id = ?').get(id) !== undefined;
  }

  runningTurns(conversation: string): string[] {
    return (
      this.#db.prepare("SELECT id FROM turns WHERE conversation_id = ? AND status = 'running'").all(conversation) as {
        id: string;
      }[]
    ).map(row => row.id);
  }

  lastTurn(conversation: string): TurnRecord | undefined {
    const row = this.#db
      .prepare(
        `SELECT id, status, started_at, ended_at, detail FROM turns WHERE conversation_id = ?
         ORDER BY started_at DESC, rowid DESC LIMIT 1`,
      )
      .get(conversation) as
      | { id: string; status: TurnRecord['status']; started_at: string; ended_at: string | null; detail: string | null }
      | undefined;
    if (!row) return undefined;
    return {
      id: row.id,
      status: row.status,
      startedAt: row.started_at,
      ...(row.ended_at ? { endedAt: row.ended_at } : {}),
      ...(row.detail ? { detail: row.detail } : {}),
    };
  }

  // Inputs the model has not received yet ---------------------------------------------------------------------

  addPending(conversation: string, input: PendingInput): void {
    this.#db
      .prepare(
        'INSERT OR REPLACE INTO pending_inputs (id, conversation_id, turn_id, json, origin) VALUES (?, ?, ?, ?, ?)',
      )
      .run(
        input.id,
        conversation,
        input.turnId,
        JSON.stringify(input.message),
        input.origin ? JSON.stringify(input.origin) : null,
      );
  }

  removePending(id: string): void {
    this.#db.prepare('DELETE FROM pending_inputs WHERE id = ?').run(id);
  }

  pending(conversation: string): PendingInput[] {
    return (
      this.#db
        .prepare('SELECT id, turn_id, json, origin FROM pending_inputs WHERE conversation_id = ? ORDER BY seq')
        .all(conversation) as { id: string; turn_id: string; json: string; origin: string | null }[]
    ).map(row => ({
      id: row.id,
      turnId: row.turn_id,
      message: JSON.parse(row.json) as UserModelMessage,
      ...(row.origin ? { origin: JSON.parse(row.origin) as TurnOrigin } : {}),
    }));
  }

  // Meta -----------------------------------------------------------------------------------------------------

  getMeta(conversation: string, key: string): string | undefined {
    return (
      this.#db.prepare('SELECT value FROM meta WHERE conversation_id = ? AND key = ?').get(conversation, key) as
        | { value: string }
        | undefined
    )?.value;
  }

  setMeta(conversation: string, key: string, value: string | undefined): void {
    if (value === undefined)
      this.#db.prepare('DELETE FROM meta WHERE conversation_id = ? AND key = ?').run(conversation, key);
    else
      this.#db
        .prepare('INSERT OR REPLACE INTO meta (conversation_id, key, value) VALUES (?, ?, ?)')
        .run(conversation, key, value);
  }

  // Schedules and their runs (ScheduleRepo, schedules/schedule-table.ts) ---------------------------------------

  load(): Schedule[] {
    return this.#schedules.load();
  }
  save(s: Schedule): void {
    this.#schedules.save(s);
  }
  remove(id: string): void {
    this.#schedules.remove(id);
  }
  addRun(r: ScheduleRun): void {
    this.#schedules.addRun(r);
  }
  endRun(id: string, patch: Partial<Pick<ScheduleRun, 'status' | 'result' | 'turnId' | 'endedAt'>>): void {
    this.#schedules.endRun(id, patch);
  }
  removeRun(id: string): void {
    this.#schedules.removeRun(id);
  }
  runs(scheduleId: string, limit: number): ScheduleRun[] {
    return this.#schedules.runs(scheduleId, limit);
  }
  recentRuns(limit: number): ScheduleRun[] {
    return this.#schedules.recentRuns(limit);
  }
  openRuns(): ScheduleRun[] {
    return this.#schedules.openRuns();
  }
  runByTurn(turnId: string): ScheduleRun | undefined {
    return this.#schedules.runByTurn(turnId);
  }

  // The feed (FeedRepo, review/feed-table.ts) ------------------------------------------------------------------

  addFeed(e: FeedEntry): void {
    this.#feed.addFeed(e);
  }
  feed(limit: number): FeedEntry[] {
    return this.#feed.feed(limit);
  }
  feedEntry(id: string): FeedEntry | undefined {
    return this.#feed.feedEntry(id);
  }
  pendingFeed(): FeedEntry[] {
    return this.#feed.pendingFeed();
  }
  markFeed(ids: readonly string[], mark: 'reviewed' | 'seen'): void {
    this.#feed.markFeed(ids, mark);
  }
  noteFeed(id: string, note: ActivityNote): void {
    this.#feed.noteFeed(id, note);
  }
  pruneFeed(keep: number): void {
    this.#feed.pruneFeed(keep);
  }
  pendingIn(conversation: string): string[] {
    return this.#feed.pendingIn(conversation);
  }
}
