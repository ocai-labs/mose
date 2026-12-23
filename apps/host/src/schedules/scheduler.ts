// The scheduler: it keeps the schedules in memory
// over the ScheduleRepo, checks the clock every 30 seconds and asks Fire to start whatever is due. The rules are here,
// not in a prompt: the 50-schedule cap, the 15-minute minimum interval, one catch-up run for slots missed
// while the host was off, "late" after 2 minutes, one run row for a skip repeated for the same reason, a retry after
// every skip (its text names the local time of the retry actually planned: retryAt, or the next slot when sooner), a
// due slot that waits while a run of it is still going, Run now that is refused rather than skipped, and the end of a
// schedule at its until, its maxRuns, or (once) after it ran.
import { randomUUID } from 'node:crypto';
import type { RunStatus, ScheduleView } from '@mose/protocol';
import { localShort, localStamp, userZone } from '../shared/time.ts';
import type { Fire, FireResult, FireRun, Schedule, ScheduleRepo, ScheduleRun } from './types.ts';
import {
  describeEnds,
  describeWhen,
  MIN_INTERVAL_MINUTES,
  nextSlot,
  parseUntil,
  parseWhen,
  ScheduleError,
  scheduleTiming,
  USER_REFUSALS,
  type WhenInput,
} from './when.ts';

/** What schedule_create gives (and, partly, schedule_update). */
export interface ScheduleInput {
  kind: 'reminder' | 'task';
  title: string;
  /** reminder: what the user is told. */
  message?: string;
  /** task: what each run does. */
  prompt?: string;
  when: WhenInput;
  /** Local 'YYYY-MM-DD HH:MM' (a bare date: the end of that day); no run starts after it. update: '' removes it. */
  until?: string;
  /** update: 0 removes it. */
  maxRuns?: number;
}

export interface SchedulerOptions {
  /** Starts a run (see Fire). It may throw: the run is then skipped and retried in 5 minutes. */
  fire: Fire;
  /** The schedules or their runs changed (the page's list is sent again). */
  changed(): void;
  /** A run ended with this status and one-line result (a goal that the schedule tracks records it). */
  ran?(scheduleId: string, status: RunStatus, result: string | undefined): void;
  /** A run of this schedule is still going: a due slot waits (it runs, late if need be, once that one ended). */
  running?(s: Schedule): boolean;
  now?(): number;
  /** The user's IANA zone (default: the process zone). A change moves the local times' next runs. */
  zone?(): string;
  /** The shortest interval (default 15; MOSE_SCHEDULE_MIN_INTERVAL lowers it for real-run acceptance tests). */
  minIntervalMinutes?: number;
  setInterval?: typeof setInterval;
  clearInterval?: typeof clearInterval;
  log(line: string): void;
}

export const MAX_SCHEDULES = 50;
/** Ended (done or cancelled) schedules kept for the page; older ones are deleted with their runs. */
export const MAX_ENDED = 100;
/** Runs per schedule the page lists. */
export const MAX_RUNS = 20;
/** A run that starts more than this after its slot is late (a missed time caught up). */
export const LATE_MS = 2 * 60_000;
export const TICK_MS = 30_000;
/** A skip that names no retry (or Fire threw) is tried again after this. */
const RETRY_AFTER_SKIP_MS = 5 * 60_000;
/** A skip for want of a model is tried again after this. */
export const RETRY_NO_MODEL_MS = 30 * 60_000;
/** The longest report a later run compares with. */
const REPORT_MAX = 2000;
const TITLE_MAX = 60;
const MESSAGE_MAX = 1000;
const PROMPT_MAX = 4000;
const RESULT_MAX = 500;
const RUN_RESULT_MAX = 200;
/** What a skip's reason leaves room for in its run row: '; will try again at YYYY-MM-DD HH:MM'. */
const RETRY_TEXT_MAX = 40;
const RETRY_TEXT = '; will try again at ';
const MAX_RUNS_LIMIT = 1000;

const iso = (ms: number) => new Date(ms).toISOString();
const given = <T>(value: T | null | undefined): value is T => value !== undefined && value !== null;
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
const clip = (text: string, limit: number) => (text.length > limit ? `${text.slice(0, limit - 1)}…` : text);
const ended = (s: Schedule) => s.status === 'done' || s.status === 'cancelled';
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function text(value: unknown, key: string, limit: number): string {
  if (typeof value !== 'string' || !value.trim()) throw new ScheduleError(`Missing ${key}`);
  const trimmed = value.trim();
  if (trimmed.length > limit) throw new ScheduleError(`${key} cannot exceed ${limit} characters`);
  return trimmed;
}

function maxRuns(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_RUNS_LIMIT)
    throw new ScheduleError(`maxRuns must be a whole number from 1 to ${MAX_RUNS_LIMIT}`);
  return value;
}

/** Applies a new title, message or prompt to `next` (a reminder has a message, a task a prompt). */
function patchText(next: Schedule, patch: Partial<ScheduleInput>) {
  if (given(patch.kind) && patch.kind !== next.kind)
    throw new ScheduleError('kind cannot change; cancel this one and create a new one');
  if (given(patch.title)) next.title = text(patch.title, 'title', TITLE_MAX);
  if (given(patch.message)) {
    if (next.kind !== 'reminder') throw new ScheduleError('A task takes prompt, not message');
    next.message = text(patch.message, 'message', MESSAGE_MAX);
  }
  if (given(patch.prompt)) {
    if (next.kind !== 'task') throw new ScheduleError('A reminder takes message, not prompt');
    next.prompt = text(patch.prompt, 'prompt', PROMPT_MAX);
  }
}

function validZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

export class Scheduler {
  readonly #repo: ScheduleRepo;
  readonly #o: SchedulerOptions;
  #items: Schedule[];
  #timer: ReturnType<typeof setInterval> | undefined;
  #ticking = false;
  #closed = false;

  constructor(repo: ScheduleRepo, o: SchedulerOptions) {
    this.#repo = repo;
    this.#o = o;
    this.#items = repo.load();
  }

  /** Ticks now (a catch-up after a restart; settle the runs a restart cut off first) and then every 30 seconds. */
  start(): void {
    if (this.#timer || this.#closed) return;
    this.tick();
    const timer = (this.#o.setInterval ?? setInterval)(() => this.tick(), TICK_MS);
    (timer as { unref?: () => void }).unref?.();
    this.#timer = timer;
  }

  close(): void {
    this.#closed = true;
    if (this.#timer) (this.#o.clearInterval ?? clearInterval)(this.#timer);
    this.#timer = undefined;
  }

  /** Starts every due run (one per schedule: missed slots give one catch-up) and ends the schedules that are over. */
  tick(): void {
    if (this.#closed || this.#ticking) return;
    this.#ticking = true;
    try {
      this.#syncZone();
      const now = this.#now();
      let dirty = false;
      const active = this.#items
        .filter(s => s.status === 'active')
        .sort((a, b) => (a.nextAt ?? '').localeCompare(b.nextAt ?? ''));
      for (const s of active) {
        try {
          if (s.status === 'active' && this.#tickOne(s, now)) dirty = true;
        } catch (error) {
          this.#o.log(`[schedule] ${s.id} tick failed: ${message(error)}`);
        }
      }
      if (dirty) this.#o.changed();
    } finally {
      this.#ticking = false;
    }
  }

  /** One active schedule on the tick: its due run, or its end. True when it changed. */
  #tickOne(s: Schedule, now: number): boolean {
    if (!s.nextAt || (s.until && now > Date.parse(s.until))) {
      // Nothing more to start: it is done once its last run has ended.
      if (!this.#openRun(s)) {
        this.#end(s, now);
        return true;
      }
      if (!s.nextAt) return false;
      delete s.nextAt;
      this.#repo.save(s);
      return true;
    }
    const slot = Date.parse(s.nextAt);
    if (slot > now || this.#o.running?.(s)) return false;
    this.#run(s, { n: s.runCount + 1, slot, late: now - slot > LATE_MS, manual: false }, now);
    return true;
  }

  /** A new active schedule in `conversation`. Throws ScheduleError (the message is for the model). */
  create(input: ScheduleInput, conversation: string): Schedule {
    this.#syncZone();
    const now = this.#now();
    const zone = this.#zone();
    if (this.#items.filter(s => !ended(s)).length >= MAX_SCHEDULES)
      throw new ScheduleError(
        `There can be at most ${MAX_SCHEDULES} scheduled reminders and tasks; cancel one that is no longer needed first`,
      );
    if (typeof conversation !== 'string' || !conversation) throw new ScheduleError('Missing conversation');
    const { kind } = input;
    if (kind !== 'reminder' && kind !== 'task') throw new ScheduleError('kind must be reminder or task');
    const at = iso(now);
    const s: Schedule = {
      id: `s-${randomUUID()}`,
      conversation,
      kind,
      title: text(input.title, 'title', TITLE_MAX),
      when: parseWhen(input.when, zone, now, { minIntervalMinutes: this.#minInterval }),
      status: 'active',
      runCount: 0,
      createdAt: at,
      updatedAt: at,
      editedAt: at,
      zone,
    };
    if (kind === 'task') {
      if (given(input.message)) throw new ScheduleError('A task takes prompt, not message');
      s.prompt = text(input.prompt, 'prompt', PROMPT_MAX);
    } else {
      if (given(input.prompt)) throw new ScheduleError('A reminder takes message, not prompt');
      s.message = text(input.message, 'message', MESSAGE_MAX);
    }
    if (given(input.until) && input.until !== '') s.until = iso(parseUntil(input.until, zone, now));
    if (given(input.maxRuns)) s.maxRuns = maxRuns(input.maxRuns);
    this.#schedule(s, now);
    this.#repo.save(s);
    this.#items.push(s);
    this.#o.changed();
    return structuredClone(s);
  }

  /**
   * Changes a live schedule: title, message or prompt, its timing (when, until: '' removes it, maxRuns: 0 removes
   * it) and pause or resume. A timing change or a resume plans the next run from now. Throws ScheduleError.
   */
  update(id: string, patch: Partial<ScheduleInput> & { status?: 'active' | 'paused' }): Schedule {
    this.#syncZone();
    const s = this.#require(id);
    const now = this.#now();
    if (ended(s)) throw new ScheduleError('This schedule has ended and cannot change; create a new one', 'ended');
    const next = structuredClone(s);
    patchText(next, patch);
    if (given(patch.status)) {
      if (patch.status !== 'active' && patch.status !== 'paused')
        throw new ScheduleError('status must be active or paused');
      next.status = patch.status;
    }
    if (this.#patchTiming(next, patch, now) || next.status !== s.status) this.#schedule(next, now);
    next.updatedAt = iso(now);
    next.editedAt = next.updatedAt;
    this.#repo.save(next);
    this.#items[this.#items.indexOf(s)] = next;
    this.#o.changed();
    return structuredClone(next);
  }

  /** Applies when, until ('' removes it) and maxRuns (0 removes it) to `next`; true when any was given. */
  #patchTiming(next: Schedule, patch: Partial<ScheduleInput>, now: number): boolean {
    let timing = false;
    if (given(patch.when)) {
      next.when = parseWhen(patch.when, next.zone, now, { minIntervalMinutes: this.#minInterval });
      if (next.when.type === 'once' && next.runCount)
        throw new ScheduleError('A schedule that has already run cannot become one-time; create a new one');
      timing = true;
    }
    if (patch.until === '') delete next.until;
    else if (given(patch.until)) next.until = iso(parseUntil(patch.until, next.zone, now));
    if (patch.maxRuns === 0) delete next.maxRuns;
    else if (given(patch.maxRuns)) next.maxRuns = maxRuns(patch.maxRuns);
    return timing || given(patch.until) || given(patch.maxRuns);
  }

  /** Ends a live schedule for good (a run still going finishes). Throws ScheduleError. */
  cancel(id: string): Schedule {
    const s = this.#require(id);
    if (ended(s)) throw new ScheduleError('This schedule has already ended', 'ended');
    const now = this.#now();
    s.status = 'cancelled';
    delete s.nextAt;
    s.updatedAt = iso(now);
    this.#repo.save(s);
    this.#prune();
    this.#o.changed();
    return structuredClone(s);
  }

  /**
   * Runs it once now, outside its plan (a paused one too); it counts toward maxRuns and leaves the next planned run
   * where it was. The user asked for it, so a run that cannot start leaves no trace (no skip row, the plan as it was)
   * and throws ScheduleError with the page's text (USER_REFUSALS): it has ended, a run of it is still going, it
   * cannot run right now, or no model.
   */
  runNow(id: string): Exclude<FireResult, { skipped: string }> {
    this.#syncZone();
    const s = this.#require(id);
    if (ended(s)) throw new ScheduleError(USER_REFUSALS.ended, 'ended');
    if (this.#o.running?.(s)) throw new ScheduleError(USER_REFUSALS.running, 'running');
    const now = this.#now();
    const result = this.#run(s, { n: s.runCount + 1, slot: now, late: false, manual: true }, now);
    if ('skipped' in result) {
      const why = result.why ?? 'busy';
      throw new ScheduleError(USER_REFUSALS[why], why);
    }
    this.#o.changed();
    return result;
  }

  get(id: string): Schedule | undefined {
    const s = this.#items.find(item => item.id === id);
    return s && structuredClone(s);
  }

  /** Every schedule (of one conversation), in the order they were created. */
  list(conversation?: string): Schedule[] {
    this.#syncZone();
    return this.#items
      .filter(s => conversation === undefined || s.conversation === conversation)
      .map(s => structuredClone(s));
  }

  /** The page's list: active ones soonest first, then paused, then ended ones newest first; each with its last runs. */
  view(): ScheduleView[] {
    this.#syncZone();
    const now = this.#now();
    const rank = { active: 0, paused: 1, done: 2, cancelled: 2 };
    return [...this.#items]
      .sort(
        (a, b) =>
          rank[a.status] - rank[b.status] ||
          (a.status === 'active'
            ? (a.nextAt ?? '￿').localeCompare(b.nextAt ?? '￿')
            : a.status === 'paused'
              ? a.createdAt.localeCompare(b.createdAt)
              : b.updatedAt.localeCompare(a.updatedAt)),
      )
      .map(s => this.#viewOf(s, now));
  }

  #viewOf(s: Schedule, now: number): ScheduleView {
    const timing = scheduleTiming(s.when, s.zone);
    const runs = this.#repo.runs(s.id, MAX_RUNS).map(run => ({
      at: run.at,
      ...(run.status ? { status: run.status } : {}),
      ...(run.result ? { result: run.result } : {}),
      ...(run.manual ? { manual: true } : {}),
    }));
    return {
      id: s.id,
      conversation: s.conversation,
      title: s.title,
      kind: s.kind,
      status: s.status,
      text: (s.kind === 'reminder' ? s.message : s.prompt) ?? '',
      when: describeWhen(s.when, s.zone, now),
      ends: describeEnds(s, s.zone, now),
      ...(timing ? { timing } : {}),
      ...(s.until ? { until: s.until } : {}),
      runCount: s.runCount,
      ...(s.maxRuns ? { maxRuns: s.maxRuns } : {}),
      ...(s.nextAt && s.status === 'active' ? { nextAt: s.nextAt } : {}),
      ...(s.lastRunAt ? { lastRunAt: s.lastRunAt } : {}),
      ...(s.lastResult ? { lastResult: s.lastResult } : {}),
      ...(s.lastStatus ? { lastStatus: s.lastStatus } : {}),
      ...(this.#o.running?.(s) ? { running: true } : {}),
      ...(runs.length ? { runs } : {}),
    };
  }

  /**
   * Ends an open run (a task's turn finished): the run row gets its status and result, the schedule its last*; a
   * schedule with no runs left is then done. report: the run's whole report, kept on the schedule (lastReport) for the
   * next run to compare with; a run without one leaves the previous. A run that is not open (unknown, or already
   * ended) is ignored.
   */
  recordResult(runId: string, status: RunStatus, result?: string, report?: string): void {
    const run = this.#repo.openRuns().find(r => r.id === runId);
    if (!run) {
      this.#o.log(`[schedule] result for a run that is not open: ${runId}`);
      return;
    }
    const now = this.#now();
    const at = iso(now);
    const line = result === undefined ? '' : oneLine(result);
    this.#repo.endRun(runId, { status, ...(line ? { result: clip(line, RUN_RESULT_MAX) } : {}), endedAt: at });
    const s = this.#items.find(item => item.id === run.scheduleId);
    if (s) {
      // A run stopped before its turn began never ran: like any skip, it does not count.
      if (status === 'skipped') s.runCount = Math.max(0, s.runCount - 1);
      s.lastStatus = status;
      if (line) s.lastResult = clip(line, RESULT_MAX);
      else delete s.lastResult;
      const full = report?.trim();
      if (full) s.lastReport = { n: run.n, status, at, text: clip(full, REPORT_MAX) };
      s.updatedAt = at;
      if (!ended(s) && !s.nextAt && this.#nextAfter(s, now) === undefined) this.#end(s, now);
      else this.#repo.save(s);
      this.#o.ran?.(s.id, status, line || undefined);
    }
    this.#o.changed();
  }

  /** Forgets a deleted conversation's schedules (the store deletes their rows with the conversation). */
  removeConversation(conversation: string): void {
    const before = this.#items.length;
    this.#items = this.#items.filter(s => s.conversation !== conversation);
    if (this.#items.length !== before) this.#o.changed();
  }

  // ---------------------------------------------------------------------------------------------------------------

  #now(): number {
    return this.#o.now?.() ?? Date.now();
  }

  get #minInterval(): number {
    return this.#o.minIntervalMinutes ?? MIN_INTERVAL_MINUTES;
  }

  #zone(): string {
    const zone = this.#o.zone?.() ?? userZone();
    return validZone(zone) ? zone : 'UTC';
  }

  #require(id: string): Schedule {
    const s = typeof id === 'string' ? this.#items.find(item => item.id === id) : undefined;
    if (!s) throw new ScheduleError('Schedule not found; schedule_list shows the scheduleId of each one', 'gone');
    return s;
  }

  /** The schedule's newest run has not ended. */
  #openRun(s: Schedule): boolean {
    const last = this.#repo.runs(s.id, 1)[0];
    return last !== undefined && last.status === undefined;
  }

  /**
   * Records a run, asks Fire to start it, and plans what comes next. The run's row is written before Fire is called
   * (Fire may record the turn on it at once); a skip for the same reason as the schedule's previous row takes its row
   * back out, so a skip repeated slot after slot (the user busy there) stays one row.
   */
  #run(s: Schedule, run: FireRun, now: number): FireResult {
    const at = iso(now);
    const previous = this.#repo.runs(s.id, 1)[0];
    const runId = `r-${randomUUID()}`;
    this.#repo.addRun({
      id: runId,
      scheduleId: s.id,
      conversation: s.conversation,
      at,
      slot: iso(run.slot),
      n: run.n,
      manual: run.manual,
      late: run.late,
    });
    let result: FireResult;
    try {
      result = this.#o.fire(structuredClone(s), run, runId);
    } catch (error) {
      result = { skipped: `Failed to start: ${message(error)}`, retryAt: now + RETRY_AFTER_SKIP_MS, why: 'busy' };
    }
    if (run.manual && 'skipped' in result) {
      // Run now that could not start: runNow refuses it, and nothing changed.
      this.#dropRun(runId);
      return result;
    }
    // A skip's text names its retry, so that is worked out first (a skip leaves runCount, which it reads, as it was).
    if ('skipped' in result) this.#skip(s, runId, result.skipped, previous, at, this.#next(s, run, result, now));
    else this.#settle(s, runId, result, at);
    s.updatedAt = at;
    this.#plan(s, run, result, now);
    if (!ended(s)) this.#repo.save(s);
    return result;
  }

  /**
   * Ends a skipped run's row and sets the schedule's last*. It says when it is tried again (retry: none when no run is
   * left); one that repeats the previous row's reason takes its own row back out and gives that row its new retry.
   */
  #skip(s: Schedule, runId: string, skipped: string, last: ScheduleRun | undefined, at: string, retry?: number) {
    const reason = clip(oneLine(skipped) || 'Skipped', RUN_RESULT_MAX - RETRY_TEXT_MAX);
    const line = retry === undefined ? reason : `${reason}${RETRY_TEXT}${localShort(retry, this.#now(), s.zone)}`;
    if (last?.status === 'skipped' && (last.result === reason || last.result?.startsWith(`${reason}${RETRY_TEXT}`))) {
      this.#dropRun(runId);
      this.#repo.endRun(last.id, { result: line });
    } else {
      this.#o.log(`[schedule] ${s.id} skipped: ${line}`);
      this.#repo.endRun(runId, { status: 'skipped', result: line, endedAt: at });
    }
    s.lastStatus = 'skipped';
    s.lastResult = line;
  }

  /** Ends the run's row and sets the schedule's last* from what Fire did (a started run ends with recordResult). */
  #settle(s: Schedule, runId: string, result: Exclude<FireResult, { skipped: string }>, at: string) {
    s.runCount++;
    s.lastRunAt = at;
    if (!('ended' in result)) return;
    const line = oneLine(result.ended.result ?? (s.kind === 'reminder' ? (s.message ?? '') : ''));
    this.#repo.endRun(runId, {
      status: result.ended.status,
      ...(line ? { result: clip(line, RUN_RESULT_MAX) } : {}),
      endedAt: at,
    });
    s.lastStatus = result.ended.status;
    if (line) s.lastResult = clip(line, RESULT_MAX);
    else delete s.lastResult;
  }

  /** Deletes a run row that turned out to repeat the previous skip, or a Run now that did not start. */
  #dropRun(runId: string) {
    this.#repo.removeRun(runId);
  }

  /** After a run: the next slot (a retry, if a skip asked for one sooner), or the end. */
  #plan(s: Schedule, run: FireRun, result: FireResult, now: number) {
    const started = 'started' in result;
    if (run.manual) {
      // A manual run leaves the plan as it was, unless it used the last run.
      if (this.#nextAfter(s, now) === undefined) this.#over(s, started, now);
      return;
    }
    const next = this.#next(s, run, result, now);
    if (next === undefined) this.#over(s, started, now);
    else s.nextAt = iso(next);
  }

  /** When a planned run (not Run now) is followed by the next one: the next slot, or a skip's retry when sooner. */
  #next(s: Schedule, run: FireRun, result: FireResult, now: number): number | undefined {
    let next = this.#nextAfter(s, Math.max(now, run.slot));
    if ('skipped' in result) {
      // Every skip is tried again (by default 5 minutes on; with no model, 30). A retry sooner than the next slot
      // replaces it (a skipped once is still due: its retry always does, so it does not fire on every tick).
      const retryAt = result.retryAt ?? now + (result.why === 'noModel' ? RETRY_NO_MODEL_MS : RETRY_AFTER_SKIP_MS);
      const retry = Math.max(retryAt, now + 1000);
      if ((next === undefined || next <= now || retry < next) && !(s.until && retry > Date.parse(s.until)))
        next = retry;
    }
    return next;
  }

  /** No run is left: done now, or (a run still going) once that run's result is in. */
  #over(s: Schedule, started: boolean, now: number) {
    if (started) delete s.nextAt;
    else this.#end(s, now);
  }

  /**
   * The next slot after `after` within until and maxRuns; undefined when there is none. A once that has not run is
   * due at its time even when that has passed (it runs late).
   */
  #nextAfter(s: Schedule, after: number): number | undefined {
    if (s.maxRuns && s.runCount >= s.maxRuns) return undefined;
    if (s.when.type === 'once' && s.runCount) return undefined;
    const next = nextSlot(s, s.when.type === 'once' ? Number.NEGATIVE_INFINITY : after);
    return next === undefined || (s.until && next > Date.parse(s.until)) ? undefined : next;
  }

  /** Plans the first run of a schedule just created, changed or resumed (from now). Throws ScheduleError. */
  #schedule(s: Schedule, now: number) {
    if (s.status !== 'active') {
      delete s.nextAt;
      return;
    }
    if (s.maxRuns && s.runCount >= s.maxRuns)
      throw new ScheduleError(`It has already run ${s.runCount} times; maxRuns must be higher`);
    const next = nextSlot(s, s.when.type === 'once' ? Number.NEGATIVE_INFINITY : now);
    if (next === undefined) throw new ScheduleError('There is no run after this time');
    if (s.until && next > Date.parse(s.until))
      throw new ScheduleError(`until is before the first run (${localStamp(next, s.zone)})`);
    s.nextAt = iso(next);
  }

  #end(s: Schedule, now: number) {
    s.status = 'done';
    delete s.nextAt;
    s.updatedAt = iso(now);
    this.#repo.save(s);
    this.#prune();
  }

  /** Keeps every live schedule and the newest MAX_ENDED ended ones. */
  #prune() {
    const old = this.#items
      .filter(ended)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(MAX_ENDED);
    if (!old.length) return;
    for (const s of old) this.#repo.remove(s.id);
    const drop = new Set(old);
    this.#items = this.#items.filter(s => !drop.has(s));
  }

  /** After the user's zone changed, local times keep their wall-clock meaning (an interval is unaffected). */
  #syncZone() {
    const zone = this.#zone();
    const now = this.#now();
    let dirty = false;
    for (const s of this.#items) {
      if (s.zone === zone || ended(s)) continue;
      s.zone = zone;
      if (s.status === 'active' && s.nextAt && s.when.type !== 'interval') {
        const next = this.#nextAfter(s, now);
        if (next !== undefined) s.nextAt = iso(next);
      }
      this.#repo.save(s);
      dirty = true;
    }
    if (dirty) this.#o.changed();
  }
}
