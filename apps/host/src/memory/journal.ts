// The journal: one Markdown file per local day, `journal/<YYYY-MM-DD>.md`, made of entries that each start with a
// level-two heading (`## 13:14–13:20 · Main chat`), newest last. Checkpoints and window switches write here; the
// next window's handoff reads today's and yesterday's. Writes go through the memory store (secrets scrubbed, path
// guarded) and update the search index; the caller commits.
import { localDate, localTime } from '../shared/time.ts';
import type { Memory } from './memory.ts';

const DATE = /^\d{4}-\d{2}-\d{2}$/u;

function journalPath(date: string): string {
  if (!DATE.test(date)) throw new Error(`Invalid journal date: ${String(date).slice(0, 40)}`);
  return `journal/${date}.md`;
}

/** The day's journal; '' when there is none. */
export function readJournal(memory: Memory, date: string): string {
  return memory.store.read(journalPath(date));
}

/** Appends one entry to the day's journal. An entry without its own `## ` heading gets one with the current time. */
export function appendJournal(memory: Memory, date: string, entry: string): void {
  const path = journalPath(date);
  const body = entry.trim();
  if (!body) return;
  const headed = body.startsWith('## ') ? body : `## ${localTime()}\n\n${body}`;
  const before = memory.store.read(path).trimEnd();
  memory.store.writeWhole(path, `${before ? `${before}\n\n` : ''}${headed}\n`);
  memory.search.updateFile(path);
}

/** One line of text, at most `max` characters. */
const oneLine = (text: string, max: number) => {
  const line = text.replace(/\s+/gu, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/** `## 13:14–13:20 · Title`, in the day of `at`; a start on an earlier day spells out its date. */
export function journalHeading(from: number, at: number, title: string): string {
  const start = from > 0 && from <= at ? from : at;
  const day = localDate(start) === localDate(at) ? '' : `${localDate(start)} `;
  const name = oneLine(title, 80);
  return `## ${day}${localTime(start)}–${localTime(at)}${name ? ` · ${name}` : ''}`;
}

/** A journal entry: the heading, the summary, and the verified lines when there are any. */
export function journalEntry(o: {
  from: number;
  at: number;
  title: string;
  summary: string;
  verified?: readonly string[];
}): string {
  const verified = o.verified?.length ? `\n\n### Verified extraction\n\n${o.verified.join('\n')}` : '';
  return `${journalHeading(o.from, o.at, o.title)}\n\n${o.summary.trim()}${verified}\n`;
}
