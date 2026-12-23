// Starting a schedule's run (the scheduler's Fire) and ending it. A reminder
// posts in its conversation at once, with no model call. A task is a turn the host starts in the conversation that
// created it: the model sees the task's prompt and the previous result, the user sees the run's header and its answer.
// The run's status comes from run_report (done when not called); a no_change run is dropped from history and leaves
// only its run record, and a stopped run is done. The skip rules are the host's, never the model's: the user is active
// there, the previous run is still going, no model, or the conversation is gone. "Active" leaves out the messages the
// user wrote before the schedule was created or last changed (Schedule.editedAt): the message that asked for a task
// "in one minute" does not skip its run, while a turn of theirs that runs, a browser waiting for them, or a message
// written since still do. The skip's text gives the reason only; the scheduler adds when it is tried again.
import type { ChatItem, RunStatus } from '@mose/protocol';
import type { HostTurnRequest, HostTurnResult, HostTurnStart } from '../chat/host-turn.ts';
import { localDate, localShort, localTime } from '../shared/time.ts';
import type { Fire, FireResult, FireRun, RunFinished, Schedule, ScheduleRepo, ScheduleRun } from './types.ts';

/** The conversation a run posts in (a Conversation). */
export interface RunTarget {
  startHost(req: HostTurnRequest): HostTurnStart;
  /** Shows and stores the item; it lands there (a topic turns unread). */
  post(item: ChatItem): void;
  /** A line the next model turn carries (not shown, not a turn of its own); a newer note with the same key replaces it. */
  hostNote(text: string, key?: string): void;
  /**
   * The user is talking there: a turn of theirs runs or waits, the browser waits for them, or they wrote there lately
   * and after `since` (epoch ms).
   */
  userActive(since: number): boolean;
}

/** What schedule_create and schedule_update take (the scheduler validates it). */
export interface ScheduleInput {
  kind: 'reminder' | 'task';
  title: string;
  message?: string;
  prompt?: string;
  when: { at?: string; everyMinutes?: number; daily?: string; days?: number[] };
  until?: string;
  maxRuns?: number;
}

/** The parts of the Scheduler that runs and the tools use. */
export interface ScheduleControl {
  create(input: ScheduleInput, conversation: string): Schedule;
  update(id: string, patch: Partial<ScheduleInput> & { status?: 'active' | 'paused' }): Schedule;
  cancel(id: string): Schedule;
  get(id: string): Schedule | undefined;
  list(conversation?: string): Schedule[];
  /** Ends the run (its record and the schedule's last result); report: what the next run compares with. */
  recordResult(runId: string, status: RunStatus, result?: string, report?: string): void;
}

/** What run_report sets. */
export type ReportStatus = 'done' | 'no_change' | 'needs_user' | 'blocked';

export interface ScheduleRunsDeps {
  conversation(id: string): RunTarget | undefined;
  /** The conversation's history has this item (a run's header, once its turn began). */
  hasItem(conversation: string, itemId: string): boolean;
  scheduler(): ScheduleControl;
  repo: ScheduleRepo;
  hasModel(): boolean;
  /** Every finished run, quiet ones included (the feed). */
  runFinished?(r: RunFinished): void;
  /** A kept task run: checkpoint the conversation soon (180 s). */
  checkpointSoon?(conversation: string): void;
  now?(): number;
  log(line: string): void;
}

/** A skipped task tries again this much later. */
export const RETRY_MS = 5 * 60_000;
/** The longest result a run records. */
const MAX_RESULT = 2000;

interface ActiveRun {
  schedule: Schedule;
  run: FireRun;
  runId: string;
  header: RunHeader;
  report?: { status: ReportStatus; summary?: string };
}

type RunHeader = Extract<ChatItem, { kind: 'run' }>;

/** The header a run shows at the top of its turn. */
const runHeader = (
  r: Pick<ScheduleRun, 'id' | 'scheduleId' | 'at' | 'n' | 'late' | 'manual'>,
  title: string,
  turnId: string,
): RunHeader => ({
  id: `run-${r.id}`,
  kind: 'run',
  scheduleId: r.scheduleId,
  title,
  turnId,
  at: r.at,
  n: r.n,
  ...(r.late ? { late: true as const } : {}),
  ...(r.manual ? { manual: true as const } : {}),
});

const clip = (text: string) => (text.length > MAX_RESULT ? `${text.slice(0, MAX_RESULT - 1)}…` : text);

export class ScheduleRuns {
  readonly #d: ScheduleRunsDeps;
  /** Started task runs by turn id, until their turn ends. */
  readonly #byTurn = new Map<string, ActiveRun>();
  /** The same runs by run id: a later turn that carries the run's origin (a hand-back) reports into it. */
  readonly #byRun = new Map<string, ActiveRun>();
  /** The schedules whose run is still going. */
  readonly #running = new Set<string>();

  constructor(d: ScheduleRunsDeps) {
    this.#d = d;
  }

  readonly fire: Fire = (schedule, run, runId) =>
    schedule.kind === 'reminder' ? this.#remind(schedule, run, runId) : this.#start(schedule, run, runId);

  /** A run of the schedule is still going (the scheduler's due slot waits, Run now is refused). */
  isRunning(scheduleId: string): boolean {
    return this.#running.has(scheduleId);
  }

  #now() {
    return this.#d.now?.() ?? Date.now();
  }

  /** A slot in the schedule's zone: HH:MM today, else YYYY-MM-DD HH:MM. */
  #label(at: number, zone: string) {
    return localShort(at, this.#now(), zone);
  }

  #remind(s: Schedule, run: FireRun, runId: string): FireResult {
    const target = this.#d.conversation(s.conversation);
    if (!target) return { skipped: 'The conversation it belongs to no longer exists', why: 'gone' };
    const at = new Date(this.#now()).toISOString();
    const text = s.message?.trim() || s.title;
    // Late: the page words it from the slot it was due at.
    const late = run.late ? { late: true as const, slot: new Date(run.slot).toISOString() } : {};
    target.post({ id: `reminder-${runId}`, kind: 'reminder', scheduleId: s.id, title: s.title, text, at, ...late });
    const note = run.late ? ` (sent late: the host was offline at ${this.#label(run.slot, s.zone)})` : '';
    // Posting it lands it in the conversation (a topic turns unread); the note keeps the model from repeating it.
    target.hostNote(`[Reminder delivered] ${s.title}: ${text}${note} — do not repeat it`, s.id);
    this.#finished({ s, runId, status: 'sent', summary: text, manual: run.manual, kept: true });
    return { ended: { status: 'sent' } };
  }

  #start(s: Schedule, run: FireRun, runId: string): FireResult {
    const now = this.#now();
    if (!this.#d.hasModel()) return { skipped: 'No model is configured', why: 'noModel' };
    const target = this.#d.conversation(s.conversation);
    if (!target) return { skipped: 'The conversation it belongs to no longer exists', why: 'gone' };
    const retryAt = now + RETRY_MS;
    if (this.#running.has(s.id)) return { skipped: 'The previous run is still going', retryAt, why: 'running' };
    // Run now is the user's own request: it does not wait for them to stop talking. What they wrote before they made
    // or changed the schedule is not talking that it should wait for.
    if (!run.manual && target.userActive(Date.parse(s.editedAt ?? s.createdAt)))
      return { skipped: 'You are active in its conversation', retryAt, why: 'busy' };
    // The turn's id is not known yet: startHost stamps it on the header.
    const header = runHeader({ id: runId, scheduleId: s.id, at: new Date(now).toISOString(), ...run }, s.title, '');
    const active: ActiveRun = { schedule: s, run, runId, header };
    const start = target.startHost({
      text: this.#brief(s, run),
      origin: { kind: 'schedule', scheduleId: s.id, runId },
      header,
      keep: result => !this.#quiet(active, result),
    });
    if ('refused' in start) {
      if (start.refused === 'busy') return { skipped: 'Its conversation is busy', retryAt, why: 'busy' };
      if (start.refused === 'noModel') return { skipped: 'No model is configured', why: 'noModel' };
      return { skipped: 'Its conversation is closed', why: 'busy' };
    }
    this.#byTurn.set(start.turnId, active);
    this.#byRun.set(runId, active);
    this.#running.add(s.id);
    try {
      this.#d.repo.endRun(runId, { turnId: start.turnId });
    } catch (error) {
      this.#d.log(`[schedule] recording the run's turn failed: ${(error as Error).message}`);
    }
    void start.done.then(
      result => this.#ended(active, result),
      (error: unknown) =>
        this.#ended(active, {
          turnId: start.turnId,
          outcome: 'failed',
          detail: error instanceof Error ? error.message : String(error),
          answer: '',
          userJoined: false,
          dropped: false,
        }),
    );
    return { started: true };
  }

  /**
   * A completed run that reported no_change, which the user did not write into: it is not kept. A hand-back's
   * continuation of a run (which already ended: its report is final) is always kept; the feed records it as a turn.
   */
  #quiet(active: ActiveRun, result: HostTurnResult) {
    return (
      result.outcome === 'completed' && !result.userJoined && !result.continued && active.report?.status === 'no_change'
    );
  }

  /** The turn's input: the task, which run this is, and the previous result to compare with. */
  #brief(s: Schedule, run: FireRun): string {
    const now = this.#now();
    const when = run.late
      ? `; catch-up for ${this.#label(run.slot, s.zone)}`
      : run.manual
        ? '; started by the user with Run now'
        : '';
    const previous = s.lastReport;
    return [
      `Scheduled run #${run.n} of the task "${s.title}" (local time ${localDate(now, s.zone)} ${localTime(now, s.zone)}${when}).`,
      `Task: ${s.prompt ?? s.title}`,
      previous
        ? `Previous result (run #${previous.n}, ${previous.status}, ${this.#label(Date.parse(previous.at), s.zone)}): ${previous.text}`
        : 'There is no previous result: this is the first run to compare with.',
      "Your final answer is the run's report, shown to the user: write it in the language the user asked for this task in, not this message's. run_report sets its status: done (the default), no_change (nothing new: this run is then not kept in the conversation's history, only in the run records), needs_user or blocked.",
    ].join('\n\n');
  }

  #ended(active: ActiveRun, result: HostTurnResult) {
    const { schedule: s, runId } = active;
    this.#byTurn.delete(result.turnId);
    this.#byRun.delete(runId);
    this.#running.delete(s.id);
    const report = active.report;
    let status: RunStatus;
    let summary: string;
    /** The whole report the next run compares with; none for a stop, a failure or no answer at all. */
    let full: string | undefined;
    if (result.outcome === 'interrupted' && result.dropped) {
      // Stopped while it still waited for its turn: it never ran (its header is gone too), so it counts as a skip.
      status = 'skipped';
      summary = 'Stopped before it started';
    } else if (result.outcome === 'interrupted') {
      // The user stopped it: kept, and done (nothing went wrong).
      status = 'done';
      summary = 'Stopped before it finished';
    } else if (result.outcome === 'failed') {
      status = 'failed';
      summary = result.detail ? `The run failed: ${result.detail}` : 'The run failed';
    } else {
      // The user wrote into the run: it is theirs too, kept and done.
      status = result.userJoined && report?.status === 'no_change' ? 'done' : (report?.status ?? 'done');
      const answer = result.answer.trim();
      const line = report?.summary?.trim();
      summary = line || answer || 'Finished without a report';
      full = [...new Set([line, answer].filter(Boolean))].join('\n\n') || undefined;
    }
    summary = clip(summary);
    try {
      this.#d.scheduler().recordResult(runId, status, summary, full && clip(full));
    } catch (error) {
      this.#d.log(`[schedule] recording the run's result failed: ${(error as Error).message}`);
    }
    const kept = !result.dropped;
    const target = this.#d.conversation(s.conversation);
    if (kept && target) {
      // Posting the header with its status lands the run there (a topic turns unread).
      target.post({ ...active.header, turnId: result.turnId, status });
      this.#d.checkpointSoon?.(s.conversation);
    }
    this.#finished({ s, runId, turnId: result.turnId, status, summary, manual: active.run.manual, kept });
  }

  #finished(f: {
    s: Schedule;
    runId: string;
    turnId?: string;
    status: RunStatus;
    summary: string;
    manual: boolean;
    kept: boolean;
  }) {
    try {
      this.#d.runFinished?.({
        scheduleId: f.s.id,
        runId: f.runId,
        conversation: f.s.conversation,
        ...(f.turnId ? { turnId: f.turnId } : {}),
        kind: f.s.kind,
        title: f.s.title,
        status: f.status,
        summary: f.summary,
        at: new Date(this.#now()).toISOString(),
        manual: f.manual,
        kept: f.kept,
      });
    } catch (error) {
      this.#d.log(`[schedule] runFinished failed: ${(error as Error).message}`);
    }
  }

  /** At startup: runs a restart cut off end as failed, and the headers of those whose turn began say so. */
  recoverOpenRuns(): void {
    for (const r of this.#d.repo.openRuns()) this.#recover(r);
  }

  #recover(r: ScheduleRun) {
    const result = 'The host restarted before the run finished';
    try {
      this.#d.scheduler().recordResult(r.id, 'failed', result);
    } catch {
      this.#d.repo.endRun(r.id, { status: 'failed', result, endedAt: new Date(this.#now()).toISOString() });
    }
    const s = this.#d.scheduler().get(r.scheduleId);
    if (!s) return;
    // A run whose turn never stored its header only ends its record: a new header would show a run that never was.
    const header = r.turnId ? runHeader(r, s.title, r.turnId) : undefined;
    const kept = header !== undefined && this.#d.hasItem(r.conversation, header.id);
    if (kept) this.#d.conversation(r.conversation)?.post({ ...header, status: 'failed' });
    const turn = r.turnId ? { turnId: r.turnId } : {};
    this.#finished({ s, runId: r.id, ...turn, status: 'failed', summary: result, manual: r.manual, kept });
  }

  /**
   * run_report: sets the status of the scheduled run this turn is, or (runId: the run's origin a later turn carries,
   * such as a hand-back) continues while it is still open; an error text otherwise.
   */
  report(turnId: string, status: ReportStatus, summary?: string, runId?: string): string | undefined {
    const active = this.#byTurn.get(turnId) ?? (runId === undefined ? undefined : this.#byRun.get(runId));
    if (!active)
      return runId === undefined
        ? "run_report is only for a scheduled task's run, and this turn is not one."
        : 'run_report is refused: the scheduled run this turn continues has already ended, so its status is final.';
    const text = summary?.trim();
    active.report = { status, ...(text ? { summary: clip(text) } : {}) };
    return undefined;
  }
}
