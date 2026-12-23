// The user's own messages across every conversation in a time window, from transcript.db's items: what the nightly
// dream reads (memory/dreams.ts). Host turns' hidden inputs are not items, so they never count.
import type { DatabaseSync } from 'node:sqlite';

export interface UserMessage {
  id: string;
  conversation: string;
  at: string;
  text: string;
}

/** The user's messages stamped in [start, end) (ISO UTC), oldest first. */
export type UserMessages = (start: string, end: string) => UserMessage[];

export function userMessages(db: DatabaseSync): UserMessages {
  const query = db.prepare(
    `SELECT conversation_id, json FROM items WHERE kind = 'user'
     AND json_extract(json, '$.at') >= ? AND json_extract(json, '$.at') < ? ORDER BY json_extract(json, '$.at')`,
  );
  return (start, end) =>
    (query.all(start, end) as { conversation_id: string; json: string }[]).map(row => {
      const item = JSON.parse(row.json) as { id: string; at: string; text: string };
      return { id: item.id, conversation: row.conversation_id, at: item.at, text: item.text };
    });
}
