// The feed: one Activity row for every finished turn and scheduled run in
// every conversation, newest first, and which of them the main chat's morning review reads.
// - A row's id is its turn's (`turn:<turnId>`), or its run's when the run had no turn (a reminder: `run:<runId>`).
//   A scheduled run the user wrote into ends as their turn (turnEnded) and then as a run (runFinished): the run's row
//   replaces the turn's, so it is listed once.
// - Pending (the review reads it) only: a topic's scheduled task run that was kept and is not no_change, skipped or
//   sent; a topic's turn the user started (or wrote into), or a hand-back's continuation of a scheduled run there,
//   that failed or completed with an answer (one with no answer has nothing to tell). Main's turns and runs,
//   reminders, quiet (dropped) runs, stopped turns and other host turns get a row and no review mark.
// - turnEnded skips turns a schedule or the review started while they own them: runFinished records a run, and the
//   review writes its row with its turn's id (`add` with an id replaces the row of a review the user wrote into). A
//   hand-back's continuation of such a turn (TurnEndInfo.continued) is recorded here: they have finished with it.
// - seen(topic) (the user opened it or wrote in it) marks its pending rows seen. A row that would be pending is born
//   seen when the user saw that topic in the last SEEN_GRACE_MS: an answer that lands while they watch is read before
//   its turn ends (the page's markRead comes as the answer lands), and the review tells only what they have not seen.
//   A failed turn lands after its row is written (the topic turns unread), so a page watching it marks it seen then.
// - title: a row stores its own title, the turn's (its first user text) or the schedule's, and view and pending put
//   the topic's name as it is when read in front: '<topic> · <own>'. So a row always shows its topic's current name:
//   the first turn's row, written before the topic is named after that turn, shows the name once it has one, and a
//   rename later retitles every row of the topic (renamed() sends Activity again). The own title is left out when it
//   is the topic's name (a new topic is titled by its first message until it is named); main's rows show only their
//   own title (or 'Main chat' with none). A row written before this rule, whose title already starts with its topic's
//   name, shows as stored. summary: the run's result or the turn's answer (a failure's detail when there is none; a
//   quiet answer, answer.ts, is none), clipped to SUMMARY_MAX.
// - The table keeps the newest FEED_KEEP rows (when the repo can prune); view returns at most VIEW_MAX, with summaries
//   as plain text (answer.ts plainText: Activity does not render Markdown) clipped to VIEW_SUMMARY_MAX for pages.
//   pending, which the review reads, keeps the stored summary: Markdown and all, not clipped.
// - The detail (the Activity dialog): a turn's row holds its request (the user's first message, clipped to
//   REQUEST_MAX), its steps (as the chat last showed them, at most STEPS_MAX, without thumbnails: the chat keeps them)
//   and its reply (the answer, clipped to SUMMARY_MAX). A run's row gets its turn's detail: turnEnded keeps the last
//   RECENT_DETAILS turns' details, a schedule's own turn included, and runFinished takes its turn's (turnEnded comes
//   first). A reminder or a review has none. view leaves every row's detail out (pages get `activity` on every change:
//   with it a busy feed would weigh megabytes), giving only `took` of its steps (how many, browser, failed: tookOf);
//   detail(id) gives one row's, read from the table, for the page that asks (activity.get).
// - The note (task-notes.ts): after a kept turn's row with a step is written, deps.note writes its note in the
//   background (one call at a time) and noteFeed sets it on the row in place (same id, its review mark untouched),
//   then changed(). No note leaves the row as it is, and a row replaced by one with no note keeps its note
//   (feed-table.ts addFeed: a run's row may replace its turn's after the note landed). The stored title and summary stay
//   the turn's (the review reads them: the whole answer); view gives a turn row with a note the note's title (behind
//   its topic's name) and its summary unless that is empty, and every noted row the note's title and summary as `note`.
//   A run row a turn row turned into may get its turn's note: only its lines tell the detail (a run keeps its
//   schedule's title and report).
// - changed() after every change (the host broadcasts `activity`). The hooks (runFinished, turnEnded, seen) never
//   throw: a failure is logged.
import { randomUUID } from 'node:crypto';
import type { ActivityDetail, ActivityEntry, ActivityNote } from '@mose/protocol';
import type { TurnEndInfo } from '../chat/conversation-deps.ts';
import type { RunFinished } from '../schedules/types.ts';
import { plainText, saysSomething } from './answer.ts';
import type { NoteSource } from './task-notes.ts';
import type { Feed, FeedEntry, FeedRepo } from './types.ts';

/** The rows the feed table keeps. */
export const FEED_KEEP = 500;
/** The most rows view returns (and its default). */
export const VIEW_MAX = 100;
/** The longest summary, in characters. */
export const SUMMARY_MAX = 2000;
/** The longest summary view gives pages (Activity shows a few lines; the review reads pending, unclipped). */
export const VIEW_SUMMARY_MAX = 600;
/** The longest request a row keeps, in characters. */
export const REQUEST_MAX = 2000;
/** The most steps a row keeps (the first ones). */
export const STEPS_MAX = 50;
/** The turns whose detail is kept for their run's row (runFinished). */
export const RECENT_DETAILS = 20;
/** A topic seen this recently was being watched: what ends there now is seen, not pending. */
export const SEEN_GRACE_MS = 10_000;

/** The feed table; pruneFeed (keep the newest `keep` rows, by at then insertion) is used when the repo has it. */
export type FeedStore = FeedRepo & { pruneFeed?(keep: number): void };

export interface FeedLogDeps {
  repo: FeedStore;
  /** A topic (not main, and still there). */
  isTopic(id: string): boolean;
  /** The conversation's title as the list shows it. */
  title(id: string): string;
  /** The feed changed (pages get `activity`). */
  changed(): void;
  /** Writes a turn's note (task-notes.ts TaskNotes.write); undefined when it could not. Without it, no notes. */
  note?(source: NoteSource): Promise<ActivityNote | undefined>;
  now?(): number;
  log(line: string): void;
}

type Status = FeedEntry['status'];
type Detail = Pick<FeedEntry, 'request' | 'steps' | 'reply'>;

const RUN_STATUS: Record<RunFinished['status'], Status> = {
  sent: 'sent',
  done: 'done',
  no_change: 'no_change',
  needs_user: 'needs_user',
  blocked: 'blocked',
  failed: 'failed',
  // A run stopped before it started (the only skip that finishes).
  skipped: 'interrupted',
};

const TURN_STATUS: Record<TurnEndInfo['outcome'], Status> = {
  completed: 'done',
  failed: 'failed',
  interrupted: 'interrupted',
};

/** At most `max` characters, trimmed (an ellipsis ends a clipped one). */
export function clipSummary(text: string, max = SUMMARY_MAX): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max - 1).trimEnd()}…` : trimmed;
}

/** The turn's title, unless it only repeats the topic's (both may be clipped, to different lengths). */
function ownTitle(own: string, where: string): string {
  const bare = (text: string) => text.replace(/…$/u, '').trimEnd();
  const a = bare(own);
  const b = bare(where);
  if (!a || !b) return own;
  const same = a === b || (own.endsWith('…') && b.startsWith(a)) || (where.endsWith('…') && a.startsWith(b));
  return same ? '' : own;
}

/** A turn's detail as a row keeps it (see the top of this file). */
function detailOf(info: TurnEndInfo): Detail {
  const request = info.request?.trim() ? clipSummary(info.request, REQUEST_MAX) : '';
  const steps = (info.steps ?? []).slice(0, STEPS_MAX).map(step => {
    if (!step.presentation?.thumbnail) return step;
    const { thumbnail: _thumbnail, ...presentation } = step.presentation;
    return { ...step, presentation };
  });
  const reply = saysSomething(info.answer) ? clipSummary(info.answer) : '';
  return { ...(request ? { request } : {}), ...(steps.length ? { steps } : {}), ...(reply ? { reply } : {}) };
}

/** A row's `took` (pages get it, not the steps): how many, whether one used the browser, whether one failed (a step
 * the user stopped did not fail). */
export function tookOf(steps: FeedEntry['steps']): ActivityEntry['took'] {
  if (!steps?.length) return undefined;
  return {
    steps: steps.length,
    browser: steps.some(step => /^browser[_.]/.test(step.tool)),
    failed: steps.some(
      step =>
        step.presentation?.status !== 'cancelled' &&
        step.done &&
        (step.success === false || step.presentation?.status === 'error'),
    ),
  };
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export class FeedLog implements Feed {
  readonly #d: FeedLogDeps;
  readonly #now: () => number;
  /** When the user last saw each topic (this process only). */
  readonly #seenAt = new Map<string, number>();
  /** The last RECENT_DETAILS turns' details, by turn id, for their run's row. */
  readonly #details = new Map<string, Detail>();

  constructor(d: FeedLogDeps) {
    this.#d = d;
    this.#now = d.now ?? Date.now;
  }

  /** Every finished run (ScheduleRuns.runFinished). */
  runFinished(r: RunFinished): void {
    this.#guard('recording a run', () => {
      const topic = this.#d.isTopic(r.conversation);
      const status = RUN_STATUS[r.status];
      const reviewed =
        topic &&
        r.kind === 'task' &&
        r.kept &&
        r.status !== 'no_change' &&
        r.status !== 'skipped' &&
        r.status !== 'sent';
      this.#put({
        id: r.turnId ? `turn:${r.turnId}` : `run:${r.runId}`,
        conversation: r.conversation,
        kind: r.kind === 'reminder' ? 'reminder' : 'run',
        title: r.title.trim(),
        summary: clipSummary(r.summary),
        at: r.at,
        status,
        ...(r.turnId ? { turnId: r.turnId } : {}),
        scheduleId: r.scheduleId,
        kept: r.kept,
        ...(reviewed ? { review: this.#pendingOrSeen(r.conversation) } : {}),
        ...(r.turnId ? this.#takeDetail(r.turnId) : {}),
      });
    });
  }

  /** Every ended turn (ConversationDeps.turnEnded), but one a schedule or the review still owns (a schedule's leaves
   * its detail for the run's row). */
  turnEnded(conversation: string, turnId: string, info: TurnEndInfo): void {
    const kind = info.origin?.kind;
    if (kind === 'review' && !info.continued) return;
    let detail: Detail = {};
    this.#guard('keeping the detail of a turn', () => {
      detail = detailOf(info);
      this.#keepDetail(turnId, detail);
    });
    if (kind === 'schedule' && !info.continued) return;
    this.#guard('recording a turn', () => {
      const topic = this.#d.isTopic(conversation);
      const answer = saysSomething(info.answer) ? info.answer.trim() : '';
      const reviewed =
        topic &&
        (info.startedBy === 'user' || (info.continued === true && kind === 'schedule')) &&
        !info.dropped &&
        ((info.outcome === 'completed' && answer !== '') || info.outcome === 'failed');
      const summary = answer || (info.outcome === 'failed' ? (info.detail ?? '') : '');
      const entry: FeedEntry = {
        id: `turn:${turnId}`,
        conversation,
        kind: 'turn',
        title: info.title.trim(),
        summary: clipSummary(summary),
        at: new Date(this.#now()).toISOString(),
        status: TURN_STATUS[info.outcome],
        turnId,
        kept: !info.dropped,
        ...(reviewed ? { review: this.#pendingOrSeen(conversation) } : {}),
        ...detail,
      };
      this.#put(entry);
      if (!info.dropped) this.#describe(entry);
    });
  }

  /** The user opened the topic or wrote in it: its pending rows are seen (the review skips them). */
  seen(conversation: string): void {
    this.#guard('marking a topic seen', () => {
      if (!this.#d.isTopic(conversation)) return;
      this.#seenAt.set(conversation, this.#now());
      const ids = this.#d.repo.pendingIn(conversation);
      if (!ids.length) return;
      this.#d.repo.markFeed(ids, 'seen');
      this.#changed();
    });
  }

  /** A topic's name changed: pages get Activity again, its rows with the new name. */
  renamed(conversation: string): void {
    this.#guard('retitling a topic', () => {
      if (this.#d.isTopic(conversation)) this.#changed();
    });
  }

  /** What the review reads: pending rows, oldest first, titled with their topic's name. */
  pending(): FeedEntry[] {
    return this.#d.repo.pendingFeed().map(entry => this.#titled(entry));
  }

  /** The review read these (unknown ids are skipped). */
  markReviewed(ids: readonly string[]): void {
    if (!ids.length) return;
    this.#d.repo.markFeed(ids, 'reviewed');
    this.#changed();
  }

  /** A row the caller wrote (the review's own): a fresh id, or the one it names (that row is replaced). */
  add(e: Omit<FeedEntry, 'id'> & { id?: string }): FeedEntry {
    const entry = { ...e, id: e.id ?? randomUUID() } as FeedEntry;
    this.#put(entry);
    return entry;
  }

  /**
   * Activity: the newest rows, newest first (at most VIEW_MAX), without their detail, titled with their topic's name,
   * summaries as plain text clipped to VIEW_SUMMARY_MAX (see the top of this file for a noted row).
   */
  view(limit = VIEW_MAX): ActivityEntry[] {
    const n = Math.max(1, Math.min(VIEW_MAX, Math.floor(Number.isFinite(limit) ? limit : VIEW_MAX)));
    return this.#d.repo.feed(n).map(stored => {
      const { request: _request, steps, reply: _reply, note, ...row } = stored;
      const noted = note ? { note: { title: note.title, summary: note.summary } } : {};
      const took = tookOf(steps);
      const entry: ActivityEntry =
        row.kind === 'turn' && note
          ? { ...row, title: note.title, summary: note.summary.trim() ? note.summary : row.summary }
          : row;
      return {
        ...this.#titled(entry),
        summary: clipSummary(plainText(entry.summary), VIEW_SUMMARY_MAX),
        ...noted,
        ...(took ? { took } : {}),
      };
    });
  }

  /** One row's detail (the Activity dialog), with its note's lines; undefined for a row no longer kept. */
  detail(id: string): ActivityDetail | undefined {
    const stored = this.#d.repo.feedEntry(id);
    if (!stored) return undefined;
    const { request, steps, reply, note } = stored;
    return {
      ...(request === undefined ? {} : { request }),
      ...(steps === undefined ? {} : { steps }),
      ...(reply === undefined ? {} : { reply }),
      ...(note ? { lines: note.lines } : {}),
    };
  }

  /** Asks for the note of a row with steps; once written, it is set on the row in place (see the top of this file). */
  #describe(entry: FeedEntry) {
    const { note } = this.#d;
    if (!note || !entry.steps?.length) return;
    const source: NoteSource = {
      request: entry.request,
      steps: entry.steps,
      reply: entry.reply,
      // A failure's detail is its summary when it had no answer.
      status: entry.status === 'failed' && !entry.reply && entry.summary ? `failed: ${entry.summary}` : entry.status,
    };
    note(source).then(
      written => {
        if (!written) return;
        this.#guard('noting a turn', () => {
          this.#d.repo.noteFeed(entry.id, written);
          this.#changed();
        });
      },
      (error: unknown) => this.#d.log(`[feed] noting a turn failed: ${message(error)}`),
    );
  }

  #keepDetail(turnId: string, detail: Detail) {
    this.#details.delete(turnId);
    this.#details.set(turnId, detail);
    for (const oldest of this.#details.keys()) {
      if (this.#details.size <= RECENT_DETAILS) break;
      this.#details.delete(oldest);
    }
  }

  /** The turn's detail, kept by turnEnded, for its run's row (once). */
  #takeDetail(turnId: string): Detail {
    const detail = this.#details.get(turnId) ?? {};
    this.#details.delete(turnId);
    return detail;
  }

  /** The row with its topic's name as it is now in front of its own title (see the top of this file). */
  #titled<E extends ActivityEntry | FeedEntry>(entry: E): E {
    const topic = this.#d.isTopic(entry.conversation);
    const where = (topic || !entry.title.trim() ? this.#d.title(entry.conversation) : '').trim();
    if (topic && where && (entry.title === where || entry.title.startsWith(`${where} · `))) return entry;
    const own = topic ? ownTitle(entry.title.trim(), where) : entry.title.trim();
    const title = [where, own].filter(Boolean).join(' · ');
    return title === entry.title ? entry : { ...entry, title };
  }

  #put(entry: FeedEntry) {
    const { repo } = this.#d;
    repo.addFeed(entry);
    try {
      repo.pruneFeed?.(FEED_KEEP);
    } catch (error) {
      this.#d.log(`[feed] pruning failed: ${message(error)}`);
    }
    this.#changed();
  }

  #pendingOrSeen(conversation: string): 'pending' | 'seen' {
    const at = this.#seenAt.get(conversation);
    return at !== undefined && this.#now() - at <= SEEN_GRACE_MS ? 'seen' : 'pending';
  }

  #changed() {
    try {
      this.#d.changed();
    } catch (error) {
      this.#d.log(`[feed] changed() failed: ${message(error)}`);
    }
  }

  #guard(what: string, run: () => void) {
    try {
      run();
    } catch (error) {
      this.#d.log(`[feed] ${what} failed: ${message(error)}`);
    }
  }
}
