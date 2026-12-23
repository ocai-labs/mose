// The feed table in transcript.db (FeedRepo; TranscriptStore creates it with its other tables and delegates to it).
// The json column holds the whole entry; the other columns are for queries.
import type { DatabaseSync } from 'node:sqlite';
import type { FeedEntry, FeedRepo } from './types.ts';

export const FEED_TABLE = `
  CREATE TABLE IF NOT EXISTS feed (
    id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, at TEXT NOT NULL,
    review TEXT, json TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS feed_by_at ON feed (at);
  CREATE INDEX IF NOT EXISTS feed_by_review ON feed (review);
`;

type Row = { json: string };
const entries = (rows: unknown[]): FeedEntry[] => (rows as Row[]).map(row => JSON.parse(row.json) as FeedEntry);

export function feedTable(db: DatabaseSync): FeedRepo {
  return {
    /** Adds the entry, or replaces the one with its id. A replacement with no note keeps the note the row has: a
     * run's row replaces its turn's, whose note (written in the background) may have landed first. */
    addFeed(e) {
      db.prepare(
        `INSERT INTO feed (id, conversation_id, kind, status, at, review, json) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET conversation_id = excluded.conversation_id, kind = excluded.kind,
           status = excluded.status, at = excluded.at, review = excluded.review,
           json = CASE
             WHEN json_type(excluded.json, '$.note') IS NULL AND json_type(feed.json, '$.note') IS NOT NULL
               THEN json_set(excluded.json, '$.note', json(json_extract(feed.json, '$.note')))
             ELSE excluded.json
           END`,
      ).run(e.id, e.conversation, e.kind, e.status, e.at, e.review ?? null, JSON.stringify(e));
    },
    /** The newest entries, newest first. */
    feed(limit) {
      return entries(db.prepare('SELECT json FROM feed ORDER BY at DESC, rowid DESC LIMIT ?').all(limit));
    },
    feedEntry(id) {
      return entries(db.prepare('SELECT json FROM feed WHERE id = ?').all(id))[0];
    },
    /** The entries the review has not read and the user has not seen, oldest first. */
    pendingFeed() {
      return entries(db.prepare("SELECT json FROM feed WHERE review = 'pending' ORDER BY at, rowid").all());
    },
    /** Sets `review` on these entries (unknown ids are skipped), in one statement. */
    markFeed(ids, mark) {
      if (!ids.length) return;
      db.prepare(
        `UPDATE feed SET review = ?, json = json_set(json, '$.review', ?)
         WHERE id IN (SELECT value FROM json_each(?))`,
      ).run(mark, mark, JSON.stringify(ids));
    },
    /** Sets the entry's note in its json, and nothing else (its review mark stays); an unknown id is skipped. */
    noteFeed(id, note) {
      db.prepare(`UPDATE feed SET json = json_set(json, '$.note', json(?)) WHERE id = ?`).run(JSON.stringify(note), id);
    },
    /** The ids of one conversation's pending entries, oldest first. */
    pendingIn(conversation) {
      const rows = db
        .prepare("SELECT id FROM feed WHERE conversation_id = ? AND review = 'pending' ORDER BY at, rowid")
        .all(conversation) as { id: string }[];
      return rows.map(row => row.id);
    },
    pruneFeed(keep) {
      db.prepare('DELETE FROM feed WHERE id NOT IN (SELECT id FROM feed ORDER BY at DESC, rowid DESC LIMIT ?)').run(
        keep,
      );
    },
  };
}
