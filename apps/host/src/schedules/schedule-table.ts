// The schedules and schedule_runs tables in transcript.db (ScheduleRepo; TranscriptStore creates them with its other
// tables and delegates to them). The json columns hold the whole object; the other columns are for queries.
import type { DatabaseSync } from 'node:sqlite';
import type { Schedule, ScheduleRepo, ScheduleRun } from './types.ts';

export const SCHEDULE_TABLES = `
  CREATE TABLE IF NOT EXISTS schedules (
    id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, status TEXT NOT NULL, next_at TEXT, json TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS schedule_runs (
    id TEXT PRIMARY KEY, schedule_id TEXT NOT NULL, conversation_id TEXT NOT NULL, turn_id TEXT,
    at TEXT NOT NULL, status TEXT, json TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS schedule_runs_by_schedule ON schedule_runs (schedule_id, at);
  CREATE INDEX IF NOT EXISTS schedule_runs_by_turn ON schedule_runs (turn_id);
`;

type RunRow = { json: string };
const run = (row: RunRow): ScheduleRun => JSON.parse(row.json) as ScheduleRun;

/** `transaction`: the store's (remove deletes a schedule and its runs together). */
export function scheduleTable(db: DatabaseSync, transaction: (run: () => void) => void): ScheduleRepo {
  return {
    load() {
      return (db.prepare('SELECT json FROM schedules ORDER BY rowid').all() as RunRow[]).map(
        row => JSON.parse(row.json) as Schedule,
      );
    },
    save(s) {
      db.prepare(
        `INSERT INTO schedules (id, conversation_id, status, next_at, json) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET conversation_id = excluded.conversation_id, status = excluded.status,
           next_at = excluded.next_at, json = excluded.json`,
      ).run(s.id, s.conversation, s.status, s.nextAt ?? null, JSON.stringify(s));
    },
    remove(id) {
      transaction(() => {
        db.prepare('DELETE FROM schedule_runs WHERE schedule_id = ?').run(id);
        db.prepare('DELETE FROM schedules WHERE id = ?').run(id);
      });
    },
    addRun(r) {
      db.prepare(
        `INSERT INTO schedule_runs (id, schedule_id, conversation_id, turn_id, at, status, json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(r.id, r.scheduleId, r.conversation, r.turnId ?? null, r.at, r.status ?? null, JSON.stringify(r));
    },
    endRun(id, patch) {
      const row = db.prepare('SELECT json FROM schedule_runs WHERE id = ?').get(id) as RunRow | undefined;
      if (!row) return;
      const next: ScheduleRun = { ...run(row), ...patch };
      db.prepare('UPDATE schedule_runs SET turn_id = ?, status = ?, json = ? WHERE id = ?').run(
        next.turnId ?? null,
        next.status ?? null,
        JSON.stringify(next),
        id,
      );
    },
    removeRun(id) {
      db.prepare('DELETE FROM schedule_runs WHERE id = ?').run(id);
    },
    runs(scheduleId, limit) {
      const rows = db
        .prepare('SELECT json FROM schedule_runs WHERE schedule_id = ? ORDER BY at DESC, rowid DESC LIMIT ?')
        .all(scheduleId, limit) as RunRow[];
      return rows.reverse().map(run);
    },
    recentRuns(limit) {
      const rows = db
        .prepare('SELECT json FROM schedule_runs ORDER BY at DESC, rowid DESC LIMIT ?')
        .all(limit) as RunRow[];
      return rows.reverse().map(run);
    },
    openRuns() {
      return (
        db.prepare('SELECT json FROM schedule_runs WHERE status IS NULL ORDER BY at, rowid').all() as RunRow[]
      ).map(run);
    },
    runByTurn(turnId) {
      const row = db.prepare('SELECT json FROM schedule_runs WHERE turn_id = ?').get(turnId) as RunRow | undefined;
      return row ? run(row) : undefined;
    },
  };
}
