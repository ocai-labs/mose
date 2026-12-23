// The main chat's morning review: once a day the host starts a
// turn in the main chat with what happened in topics that the user has not seen (the pending feed), the user's
// HEARTBEAT.md checklist and open NOW items, and the model says something only when it is worth the user's attention.
// The rules are here, not in the prompt:
// - When (reviewDue): at the start of the day's first allowed window (PROACTIVE_PREFERENCES.md When, default 07:00);
//   never on a day marked off, never in quiet hours; when the host was off then, the first tick inside allowed hours
//   that day runs it once, marked late. It waits while main runs or waits for a turn, or the user spoke there in the
//   last 2 minutes (Conversation.userActive). No model: no review. Once a day: a completed review sets the day.
// - Retries: a review that fails marks nothing; it is tried again 10 minutes later, at most 3 times a day. The
//   attempts (day, count, last) are kept across restarts by the caller. A refused start (main busy, no model) is not
//   an attempt. A review the user stopped marks nothing either, but the day is done (they did not want it now).
// - The turn: kept only when the user wrote into it, or it completed and its answer says something (answer.ts: not
//   empty, not NO_REPLY alone); a quiet, failed or stopped review is dropped from main's history. A hand-back's
//   continuation of the review is kept by the same rule (Conversation passes keep() on).
// - When it completes: the entries in its input are marked reviewed (never by the model), the day and the time are
//   set (kept across restarts by the caller), and its `review` Activity row is written with the id of its turn's row
//   (`turn:<turnId>`), so a review the user wrote into is one row, not a turn row and a review row. The row is `said`
//   only when the answer says something; the page gets a notice only then, and not when the user wrote into the turn
//   (they are watching). The notice and the row carry the answer as plain text (answer.ts), clipped.
// - Nothing to look at (no pending entries, no checklist items, no open NOW items, main has not talked since the last
//   review): the day is done without a model call, with a quiet row.
// - The clock: its own, every minute. The first tick waits for the browser tools to be ready (ready())
//   or one TICK_MS, whichever comes first, so a review after a restart has its tools.
// - state(): nextAt is the time it is due (in the past while it waits for main, and while it runs, `running`).
// - The heartbeat (heartbeat.ts): the Schedule page shows this review as the heartbeat's row. Pause stops it from
//   running on its own (kept across restarts by the caller; no nextAt while paused) until Resume; Run now starts it at
//   once, whatever the day, the hours and the pause, unless one runs or main cannot take it. A review run now is the
//   day's review once it completes (the day is set), and is not counted as one of the day's attempts.
import { type AgentNotice, isMain, MAIN, type ReviewState, topicHref } from '@mose/protocol';
import type { HostTurnStart } from '../chat/host-turn.ts';
import { USER_REFUSALS } from '../schedules/when.ts';
import { addDays, localDate, localStamp, localTime } from '../shared/time.ts';
import { plainText, QUIET_REPLY, saysSomething } from './answer.ts';
import { HEARTBEAT_NOTE } from './heartbeat.ts';
import {
  firstWindowStart,
  isQuiet,
  nextAllowed,
  type ProactivePreferences,
  proactivePromptBlock,
} from './preferences.ts';
import type { Feed, FeedEntry, ReviewTarget } from './types.ts';

export { QUIET_REPLY, saysSomething };
export const REVIEW_TITLE = 'Morning review';
export const TICK_MS = 60_000;
/** A failed or interrupted review is tried again after this. */
export const RETRY_MS = 10 * 60_000;
/** The most reviews started in a day (the first and two retries). */
export const MAX_ATTEMPTS = 3;
/** A review that starts more than this after the day's first window opened is late. */
export const LATE_MS = 30 * 60_000;
/** The longest entry summary in the input; with many entries they share INPUT_BUDGET. */
const SUMMARY_MAX = 2000;
const SUMMARY_MIN = 200;
const INPUT_BUDGET = 40_000;
/** The longest text of a notice and of the review's own Activity row. */
const NOTICE_MAX = 300;
const ROW_MAX = 2000;

const iso = (ms: number) => new Date(ms).toISOString();
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const clip = (text: string, limit: number) => {
  const trimmed = text.trim();
  return trimmed.length > limit ? `${trimmed.slice(0, limit - 1).trimEnd()}…` : trimmed;
};

/** The first window start on a day after `today` that has one (within 8 days). */
function nextDayStart(today: string, prefs: ProactivePreferences, zone: string): number | undefined {
  for (let day = 1; day <= 8; day++) {
    const at = firstWindowStart(addDays(today, day), prefs, zone);
    if (at !== undefined) return at;
  }
  return undefined;
}

export type ReviewDue = { due: true; day: string; late: boolean } | { due: false; nextAt?: number };

/** Run now refused (one runs, no model, main cannot take it): the message is the page's text. */
export class ReviewRefusal extends Error {}

/** Whether the morning review is due now, or when it may be next (see the top of this file). */
export function reviewDue(a: {
  now: number;
  zone: string;
  prefs: ProactivePreferences;
  lastDay?: string | undefined;
  attemptsToday: number;
  lastAttemptAt?: number | undefined;
  mainBusy: boolean;
  userActive: boolean;
  hasModel: boolean;
}): ReviewDue {
  if (!a.hasModel) return { due: false };
  const { now, zone, prefs } = a;
  const today = localDate(now, zone);
  const tomorrow = (): ReviewDue => {
    const nextAt = nextDayStart(today, prefs, zone);
    return nextAt === undefined ? { due: false } : { due: false, nextAt };
  };
  const start = firstWindowStart(today, prefs, zone);
  if (start === undefined || a.lastDay === today || a.attemptsToday >= MAX_ATTEMPTS) return tomorrow();
  if (now < start) return { due: false, nextAt: start };
  if (isQuiet(now, prefs, zone)) {
    const next = nextAllowed(now, prefs, zone);
    // A later window today still gets today's review (late); otherwise the next day's first window.
    return next !== undefined && localDate(next, zone) === today ? { due: false, nextAt: next } : tomorrow();
  }
  if (a.lastAttemptAt !== undefined && now < a.lastAttemptAt + RETRY_MS)
    return { due: false, nextAt: a.lastAttemptAt + RETRY_MS };
  // Waiting for main: still due since `start` (a time in the past says so).
  if (a.mainBusy || a.userActive) return { due: false, nextAt: start };
  return { due: true, day: today, late: now - start > LATE_MS };
}

const KIND: Record<FeedEntry['kind'], string> = {
  run: 'scheduled task run',
  turn: "the user's turn, finished after they left the topic",
  reminder: 'reminder',
  review: 'review',
};

/** A topic title as Markdown link text. */
const linkText = (title: string) => title.replace(/[[\]]/gu, '').trim() || 'topic';

/** The entry's own title, without the topic's title the feed puts in front of it. */
function ownTitle(entry: FeedEntry, topic: string): string {
  const prefix = `${topic} · `;
  return entry.title.startsWith(prefix) ? entry.title.slice(prefix.length) : entry.title === topic ? '' : entry.title;
}

function topicSections(entries: FeedEntry[], title: (id: string) => string, zone: string, now: number): string {
  if (!entries.length) return '## Topics\n\nNo topic has anything new that the user has not seen.';
  const per = Math.max(SUMMARY_MIN, Math.min(SUMMARY_MAX, Math.floor(INPUT_BUDGET / entries.length)));
  const groups = new Map<string, FeedEntry[]>();
  for (const entry of entries) groups.set(entry.conversation, [...(groups.get(entry.conversation) ?? []), entry]);
  const today = localDate(now, zone);
  const when = (at: string) => {
    const ms = Date.parse(at);
    if (!Number.isFinite(ms)) return at;
    const date = localDate(ms, zone);
    return date === today ? `today ${localTime(ms, zone)}` : `${date} ${localTime(ms, zone)}`;
  };
  const sections = [...groups].map(([id, list]) => {
    const name = title(id).trim() || 'Untitled topic';
    const heading = isMain(id) ? '### Main chat' : `### ${name}\n\nLink: [${linkText(name)}](${topicHref(id)})`;
    const lines = list.map(entry => {
      const own = ownTitle(entry, name);
      const head = [when(entry.at), KIND[entry.kind], entry.status, own].filter(Boolean).join(' · ');
      const summary = clip(entry.summary, per);
      return `- ${head}${summary ? `\n${summary.replace(/^/gmu, '  ')}` : ''}`;
    });
    return `${heading}\n\n${lines.join('\n')}`;
  });
  return `## Topics with news the user has not seen (${entries.length} entries, oldest first)\n\n${sections.join('\n\n')}`;
}

/** The review turn's input: facts for the model, which the user does not see. */
export function reviewInput(a: {
  now: number;
  zone: string;
  entries: FeedEntry[];
  title(id: string): string;
  prefs: ProactivePreferences;
  heartbeat: string[];
  late: boolean;
  openNow?: string[];
}): string {
  const { now, zone } = a;
  const today = localDate(now, zone);
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone: zone, weekday: 'long' }).format(new Date(now));
  const start = firstWindowStart(today, a.prefs, zone);
  const late =
    a.late && start !== undefined
      ? ` It runs later than usual: the user's allowed hours began at ${localTime(start, zone)} today.`
      : '';
  const parts = [
    `# ${REVIEW_TITLE}: ${weekday} ${localStamp(now, zone)}\n\nThe host starts this turn in the main chat once a day, at the start of the user's allowed hours, so the main chat can tell the user what is worth knowing from their topics and their checklist. The user does not see this message, only your reply.${late}`,
    topicSections(a.entries, a.title, zone, now),
  ];
  if (a.heartbeat.length)
    parts.push(
      `## The user's checklist (HEARTBEAT.md)\n\n${a.heartbeat.map(item => `- ${item}`).join('\n')}\n\n${HEARTBEAT_NOTE}`,
    );
  if (a.openNow?.length)
    parts.push(
      `## Open items in NOW.md\n\n${a.openNow.join('\n')}\n\nMention one only when something about it is due today or needs the user.`,
    );
  const prefs = proactivePromptBlock(a.prefs);
  if (prefs) parts.push(`## Preferences\n\n${prefs}`);
  parts.push(`## What to reply

- The user reads their topics themselves. When this turn ends, the host marks every entry above as reviewed, so none of them comes up again.
- If nothing here, and nothing left unfinished in this chat yesterday, is worth the user's attention, reply with exactly ${QUIET_REPLY} and nothing else. The turn is then removed from the chat and only a line in Activity remains. This is the usual case.
- Otherwise write one short message: one pointer per topic worth mentioning, linking it as given above, or a short summary. Add anything from yesterday in this chat that was left unsaid or unfinished, and correct anything said earlier that turned out wrong.
- This turn only talks: the work of a topic continues in that topic, not here.
- Write in the language the user writes in (in this chat, or in their topics if they have not written here), not the language of this message or of the summaries.`);
  return parts.join('\n\n');
}

/** The reviews started on `day`, and when the last one started (epoch ms). */
export interface ReviewAttempts {
  day: string;
  count: number;
  lastAt?: number;
}

export interface ReviewDeps {
  /** The main chat. */
  main(): ReviewTarget;
  feed: Feed;
  preferences(): ProactivePreferences;
  /** HEARTBEAT.md's items ([] when empty). */
  heartbeat(): string[];
  /** NOW.md's open rows. */
  openNow?(): string[];
  hasModel(): boolean;
  /** The user's IANA zone. */
  zone(): string;
  /** A conversation's title as the list shows it. */
  title(id: string): string;
  /** The local day (YYYY-MM-DD) of the last completed review; kept across restarts by the caller. */
  lastDay(): string | undefined;
  setLastDay(day: string): void;
  /** When the last review ended (ISO); kept across restarts by the caller. Without it, the newest review row. */
  lastAt?(): string | undefined;
  setLastAt?(at: string): void;
  /** Today's attempts; kept across restarts by the caller. Without it, this process only. */
  attempts?(): ReviewAttempts | undefined;
  setAttempts?(a: ReviewAttempts): void;
  /** Whether the user paused it (the heartbeat's Pause); kept across restarts by the caller. */
  paused?(): boolean;
  setPaused?(paused: boolean): void;
  /** Resolves when the browser tools are ready: the first tick waits for it (or TICK_MS). */
  ready?(): Promise<unknown>;
  notify(n: AgentNotice): void;
  /** The review's state changed (pages get it again). */
  changed(): void;
  now?(): number;
  setInterval?: typeof setInterval;
  clearInterval?: typeof clearInterval;
  log(line: string): void;
}

type Ended = { entries: FeedEntry[]; kept: boolean; answer: string; turnId?: string; userJoined?: boolean };

export class Review {
  readonly #d: ReviewDeps;
  #timer: ReturnType<typeof setInterval> | undefined;
  #closed = false;
  /** A tick (and the review turn it started) is going. */
  #busy = false;
  /** A review turn is going: the time it was due. */
  #running: number | undefined;
  /** The reviews started today (kept by the caller when it can). */
  #attempts: ReviewAttempts = { day: '', count: 0 };
  #lastAt: string | undefined;
  #paused = false;
  /** The state last reported with changed(), to report a change of nextAt or quiet once. */
  #reported = '';

  constructor(d: ReviewDeps) {
    this.#d = d;
    this.#guard('reading the last review', () => {
      this.#lastAt = d.lastAt ? d.lastAt() : d.feed.view().find(entry => entry.kind === 'review')?.at;
    });
    this.#guard('reading the attempts', () => {
      const a = d.attempts?.();
      if (a && typeof a.day === 'string' && Number.isFinite(a.count)) this.#attempts = a;
    });
    this.#guard('reading the pause', () => {
      this.#paused = d.paused?.() === true;
    });
  }

  /** The user paused it: it does not run on its own. */
  get paused(): boolean {
    return this.#paused;
  }

  /** Pause or resume (the heartbeat's row). */
  setPaused(paused: boolean): void {
    if (paused === this.#paused) return;
    this.#paused = paused;
    this.#guard('saving the pause', () => this.#d.setPaused?.(paused));
    this.#d.log(`[review] ${paused ? 'paused' : 'resumed'} by the user`);
    this.#reported = '';
    this.#report();
  }

  /**
   * Run now (the heartbeat's row): starts a review at once, whatever the day, the hours and the pause; the turn goes on
   * after this returns. Throws ReviewRefusal while one runs, without a model, or when main cannot take it now.
   */
  runNow(): void {
    if (this.#closed || this.#busy) throw new ReviewRefusal(USER_REFUSALS.running);
    if (!this.#d.hasModel()) throw new ReviewRefusal(USER_REFUSALS.noModel);
    if (this.#d.main().busy) throw new ReviewRefusal(USER_REFUSALS.busy);
    const now = this.#now();
    this.#busy = true;
    let started: Promise<void> | undefined;
    try {
      const zone = this.#d.zone();
      started = this.#review(now, this.#d.preferences(), zone, { day: localDate(now, zone), late: false }, true);
    } catch (error) {
      this.#busy = false;
      throw error;
    }
    void (started ?? Promise.resolve())
      .catch(error => this.#d.log(`[review] run now failed: ${message(error)}`))
      .finally(() => {
        this.#busy = false;
        this.#running = undefined;
        this.#report();
      });
  }

  #now() {
    return this.#d.now?.() ?? Date.now();
  }

  #guard(what: string, run: () => void) {
    try {
      run();
    } catch (error) {
      this.#d.log(`[review] ${what} failed: ${message(error)}`);
    }
  }

  /**
   * Ticks every minute; the first tick comes when the browser tools are ready, or with the first minute's tick if they
   * are not by then (a review missed while the host was off runs once).
   */
  start(): void {
    if (this.#timer || this.#closed) return;
    const timer = (this.#d.setInterval ?? setInterval)(() => void this.tick(), TICK_MS);
    (timer as { unref?: () => void }).unref?.();
    this.#timer = timer;
    const ready = this.#d.ready?.();
    if (!ready) void this.tick();
    else
      void ready.then(
        () => this.tick(),
        () => {},
      );
  }

  close(): void {
    this.#closed = true;
    if (this.#timer) (this.#d.clearInterval ?? clearInterval)(this.#timer);
    this.#timer = undefined;
  }

  /** Runs the review when it is due; resolves when that review has ended. Never throws. */
  async tick(now = this.#now()): Promise<void> {
    if (this.#closed || this.#busy) return;
    this.#busy = true;
    try {
      await this.#tick(now);
    } catch (error) {
      this.#d.log(`[review] tick failed: ${message(error)}`);
    } finally {
      this.#busy = false;
      this.#running = undefined;
    }
    this.#report();
  }

  /** When the review runs next (or is due, while it runs) and last ran, quiet hours now, and how many entries wait. */
  state(): ReviewState {
    const now = this.#now();
    let quiet = false;
    let nextAt = this.#running;
    this.#guard('reading the state', () => {
      const prefs = this.#d.preferences();
      const zone = this.#d.zone();
      quiet = isQuiet(now, prefs, zone);
      if (nextAt !== undefined) return;
      const due = this.#due(now, prefs, zone);
      // Due: since the day's first window opened (a time in the past), like a review waiting for main.
      nextAt = due.due ? (firstWindowStart(due.day, prefs, zone) ?? now) : due.nextAt;
    });
    let pending = 0;
    this.#guard('reading the feed', () => {
      pending = this.#d.feed.pending().length;
    });
    return {
      ...(nextAt !== undefined ? { nextAt: iso(nextAt) } : {}),
      ...(this.#lastAt ? { lastAt: this.#lastAt } : {}),
      quiet,
      pending,
      ...(this.#running !== undefined ? { running: true } : {}),
    };
  }

  #attemptsOn(day: string): ReviewAttempts {
    return this.#attempts.day === day ? this.#attempts : { day, count: 0 };
  }

  #setAttempts(a: ReviewAttempts) {
    this.#attempts = a;
    this.#guard('saving the attempts', () => this.#d.setAttempts?.(a));
  }

  #due(now: number, prefs: ProactivePreferences, zone: string): ReviewDue {
    if (this.#paused) return { due: false };
    const attempts = this.#attemptsOn(localDate(now, zone));
    const main = this.#d.main();
    return reviewDue({
      now,
      zone,
      prefs,
      lastDay: this.#d.lastDay(),
      attemptsToday: attempts.count,
      lastAttemptAt: attempts.lastAt,
      mainBusy: main.busy,
      userActive: main.userActive,
      hasModel: this.#d.hasModel(),
    });
  }

  async #tick(now: number): Promise<void> {
    const prefs = this.#d.preferences();
    const zone = this.#d.zone();
    const due = this.#due(now, prefs, zone);
    if (!due.due) return;
    await this.#review(now, prefs, zone, due, false);
  }

  /**
   * The review of `due.day`: started synchronously (so Run now hears a refusal), then awaited. Undefined when nothing
   * started: nothing to look at (the day is done), or main refused a review that was due (the next tick tries again).
   */
  #review(
    now: number,
    prefs: ProactivePreferences,
    zone: string,
    due: { day: string; late: boolean },
    manual: boolean,
  ): Promise<void> | undefined {
    const entries = this.#d.feed.pending();
    const heartbeat = this.#d.heartbeat();
    const openNow = this.#d.openNow?.() ?? [];
    // Main's own talk since the last review may have left something unfinished: that alone is worth a look.
    const mainTalked = this.#d.feed
      .view()
      .some(e => e.conversation === MAIN && e.kind === 'turn' && (!this.#lastAt || e.at > this.#lastAt));
    if (!entries.length && !heartbeat.length && !openNow.length && !mainTalked) {
      this.#finish(due.day, { entries, kept: false, answer: '' });
      this.#d.log(`[review] ${due.day}: nothing to review`);
      return undefined;
    }
    const text = reviewInput({
      now,
      zone,
      entries,
      title: id => this.#d.title(id),
      prefs,
      heartbeat,
      late: due.late,
      openNow,
    });
    const before = this.#attemptsOn(due.day);
    const start = this.#d.main().startHost({
      text,
      origin: { kind: 'review' },
      keep: r => r.userJoined || ((r.outcome === 'completed' || r.continued === true) && saysSomething(r.answer)),
    });
    if ('refused' in start) {
      // Not an attempt: the next tick tries again.
      this.#d.log(`[review] ${due.day}: main refused the review (${start.refused})`);
      if (manual) throw new ReviewRefusal(USER_REFUSALS[start.refused === 'noModel' ? 'noModel' : 'busy']);
      return undefined;
    }
    if (!manual) this.#setAttempts({ day: due.day, count: before.count + 1, lastAt: now });
    this.#running = manual ? now : (firstWindowStart(due.day, prefs, zone) ?? now);
    this.#report();
    this.#d.log(
      `[review] ${due.day}: started (${entries.length} entries${due.late ? ', late' : ''}${manual ? ', run now' : ''})`,
    );
    return this.#ended(due.day, entries, start.done);
  }

  /** The review's turn ended: it completed, the user stopped it, or it failed (tried again later). */
  async #ended(day: string, entries: FeedEntry[], done: Extract<HostTurnStart, { done: unknown }>['done']) {
    let result: Awaited<typeof done>;
    try {
      result = await done;
    } catch (error) {
      this.#d.log(`[review] ${day}: the review failed: ${message(error)}`);
      return;
    }
    if (result.outcome === 'completed') {
      this.#finish(day, {
        entries,
        kept: !result.dropped,
        answer: result.answer,
        turnId: result.turnId,
        userJoined: result.userJoined,
      });
      return;
    }
    if (result.outcome === 'interrupted' && !this.#closed) {
      // The user stopped it: the day is done; what it would have read waits for the next review.
      this.#stopped(day, result.turnId, result.dropped);
      return;
    }
    this.#d.log(
      `[review] ${day}: the review ${result.outcome}${result.detail ? ` (${result.detail})` : ''}; attempt ${this.#attemptsOn(day).count} of ${MAX_ATTEMPTS}`,
    );
  }

  #setDay(day: string, at: string) {
    this.#guard('saving the day', () => this.#d.setLastDay(day));
    this.#guard('saving the time', () => this.#d.setLastAt?.(at));
    this.#lastAt = at;
    this.#reported = '';
  }

  /** The user stopped the review of `day`: the day is done, nothing is marked, and its row says so. */
  #stopped(day: string, turnId: string, dropped: boolean) {
    const at = iso(this.#now());
    this.#setDay(day, at);
    this.#guard('adding the Activity row', () =>
      this.#d.feed.add({
        id: `turn:${turnId}`,
        kind: 'review',
        status: 'interrupted',
        count: 0,
        conversation: MAIN,
        title: REVIEW_TITLE,
        summary: 'Stopped by the user',
        at,
        kept: !dropped,
        turnId,
      }),
    );
    this.#d.log(`[review] ${day}: stopped by the user`);
  }

  /** The review of `day` completed: mark what it read, set the day, write its row, notify when it said something. */
  #finish(day: string, r: Ended) {
    const at = iso(this.#now());
    const said = saysSomething(r.answer);
    const text = said ? plainText(r.answer) : '';
    this.#guard('marking the feed', () => this.#d.feed.markReviewed(r.entries.map(entry => entry.id)));
    this.#setDay(day, at);
    const count = r.entries.length;
    const summary = said
      ? clip(text, ROW_MAX)
      : count
        ? `Reviewed ${count} ${count === 1 ? 'entry' : 'entries'}; nothing to say`
        : r.turnId
          ? 'Checked the checklist and open items; nothing to say'
          : 'Nothing to review';
    this.#guard('adding the Activity row', () =>
      this.#d.feed.add({
        // The turn's own row (a review the user wrote into has one): this one replaces it.
        ...(r.turnId ? { id: `turn:${r.turnId}` } : {}),
        kind: 'review',
        status: said ? 'said' : 'quiet',
        count,
        conversation: MAIN,
        title: REVIEW_TITLE,
        summary,
        at,
        kept: r.kept,
        ...(r.turnId ? { turnId: r.turnId } : {}),
      }),
    );
    // The user wrote into it: they are watching main, and read the answer as it lands.
    if (said && !r.userJoined)
      this.#guard('notifying', () =>
        this.#d.notify({ kind: 'review', title: REVIEW_TITLE, text: clip(text, NOTICE_MAX), at, conversation: MAIN }),
      );
  }

  /** changed() when the state differs from what was last reported. */
  #report() {
    if (this.#closed) return;
    const state = this.state();
    const key = JSON.stringify(state);
    if (key === this.#reported) return;
    this.#reported = key;
    this.#guard('changed()', () => this.#d.changed());
  }
}
