// The delegated_tasks table in transcript.db (TaskRepo; TranscriptStore creates it with its other tables). The json
// column holds the whole task; the other columns are for queries.
import type { DatabaseSync } from 'node:sqlite';
import type { DelegatedTask, TaskRepo } from './types.ts';

export const TASK_TABLE = `
  CREATE TABLE IF NOT EXISTS delegated_tasks (
    id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL,
    closed INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, json TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS delegated_tasks_by_conversation ON delegated_tasks (conversation_id, closed);
`;

type Row = { json: string };
const task = (row: Row): DelegatedTask => JSON.parse(row.json) as DelegatedTask;

export function taskTable(db: DatabaseSync): TaskRepo {
  return {
    saveTask(t) {
      db.prepare(
        `INSERT INTO delegated_tasks (id, conversation_id, kind, status, closed, updated_at, json)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET status = excluded.status, closed = excluded.closed,
           updated_at = excluded.updated_at, json = excluded.json`,
      ).run(t.id, t.conversation, t.kind, t.status, t.closed ? 1 : 0, t.updatedAt, JSON.stringify(t));
    },
    task(id) {
      const row = db.prepare('SELECT json FROM delegated_tasks WHERE id = ?').get(id) as Row | undefined;
      return row ? task(row) : undefined;
    },
    openTasks(conversation) {
      return (
        db
          .prepare('SELECT json FROM delegated_tasks WHERE conversation_id = ? AND closed = 0 ORDER BY rowid')
          .all(conversation) as Row[]
      ).map(task);
    },
    runningTasks() {
      return (
        db.prepare("SELECT json FROM delegated_tasks WHERE status = 'running' ORDER BY rowid").all() as Row[]
      ).map(task);
    },
    pruneClosed(before) {
      db.prepare('DELETE FROM delegated_tasks WHERE closed = 1 AND updated_at < ?').run(before);
    },
  };
}
