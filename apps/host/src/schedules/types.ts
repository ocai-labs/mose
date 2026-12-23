// The shared shapes of scheduled reminders and tasks: what is stored, one run of a schedule,
// how the scheduler starts a run (Fire), where they are kept (ScheduleRepo, implemented by TranscriptStore), and what
// a finished run reports (RunFinished, for the feed).
import type { RunStatus } from '@mose/protocol';

/**
 * When a schedule runs, in the user's zone (Schedule.zone). once: local 'YYYY-MM-DD HH:MM'; interval: every so many
 * minutes from its creation; daily: local 'HH:MM', on the ISO weekdays listed (1 = Monday … 7 = Sunday; all when
 * absent).
 */
export type ScheduleWhen =
  | { type: 'once'; at: string }
  | { type: 'interval'; minutes: number }
  | { type: 'daily'; time: string; days?: number[] };

export interface Schedule {
  id: string;
  /** The conversation that created it (MAIN or a topic id): it runs and posts there. */
  conversation: string;
  kind: 'reminder' | 'task';
  title: string;
  /** reminder: what the user is told. */
  message?: string;
  /** task: what each run does (the model sees it; the user does not). */
  prompt?: string;
  when: ScheduleWhen;
  /** ISO instant; no run starts after it. */
  until?: string;
  maxRuns?: number;
  status: 'active' | 'paused' | 'done' | 'cancelled';
  /** ISO; the next time it is due (absent when it is not active or has no more runs). */
  nextAt?: string;
  lastRunAt?: string;
  lastStatus?: RunStatus;
  /** The last result as one line (the page's list). */
  lastResult?: string;
  /** The last kept run's whole report (at most 2000 characters): what the next run compares with. */
  lastReport?: { n: number; status: RunStatus; at: string; text: string };
  runCount: number;
  createdAt: string;
  updatedAt: string;
  /**
   * ISO; when create or update last changed it (updatedAt also moves with every run). The user's messages before it
   * (the one that asked for it among them) do not skip its runs. Absent in older rows: createdAt.
   */
  editedAt?: string;
  /** The IANA zone `when` and nextAt were computed in. */
  zone: string;
}

/** One run of a schedule. It has no status until it ends (openRuns: the runs a restart cut off). */
export interface ScheduleRun {
  id: string;
  scheduleId: string;
  conversation: string;
  /** A task run's turn (a reminder has none). */
  turnId?: string;
  /** ISO; when it started. */
  at: string;
  /** ISO; the slot it ran for (a manual run: when it was asked for). */
  slot: string;
  /** Its number among the schedule's runs, from 1. */
  n: number;
  /** Started with Run now. */
  manual: boolean;
  /** Ran more than 2 minutes after its slot (a missed time caught up). */
  late: boolean;
  status?: RunStatus;
  result?: string;
  endedAt?: string;
}

/** The run the scheduler asks Fire to start. slot: epoch ms. */
export interface FireRun {
  n: number;
  slot: number;
  late: boolean;
  manual: boolean;
}

/**
 * What starting a run did:
 * - `{ started: true }`: a task's turn began; it ends later (the run is ended with ScheduleRepo.endRun);
 * - `{ ended }`: it ended at once (a reminder posted: `{ status: 'sent' }`);
 * - `{ skipped }`: it did not run, for that reason; retryAt (epoch ms) tries again (default: 5 minutes on). `why`
 *   sorts the reason for Run now's refusal (SkipWhy). The reason does not say when it is tried again: the scheduler
 *   adds that, from the retry it actually plans (retryAt, or the next slot when that comes sooner).
 */
export type FireResult =
  | { started: true }
  | { ended: { status: RunStatus; result?: string } }
  | { skipped: string; retryAt?: number; why?: SkipWhy };

/**
 * Why a run did not start: a run of it is still going, it cannot run now (busy, the user active, closing), no model,
 * or its conversation is gone.
 */
export type SkipWhy = 'running' | 'busy' | 'noModel' | 'gone';

/** Starts a run of the schedule; runId is the ScheduleRun the scheduler recorded for it. */
export type Fire = (schedule: Schedule, run: FireRun, runId: string) => FireResult;

/** Where schedules and their runs are kept (TranscriptStore). */
export interface ScheduleRepo {
  /** Every schedule, in the order they were first saved. */
  load(): Schedule[];
  /** Inserts or replaces the schedule (it keeps its place in load()). */
  save(s: Schedule): void;
  /** Deletes the schedule and its runs. */
  remove(id: string): void;
  addRun(r: ScheduleRun): void;
  /** Merges the patch into the run (also used to record a task run's turnId once its turn began). */
  endRun(id: string, patch: Partial<Pick<ScheduleRun, 'status' | 'result' | 'turnId' | 'endedAt'>>): void;
  /** Deletes one run row (a skip that only repeats the previous one's reason). */
  removeRun(id: string): void;
  /** The schedule's newest `limit` runs, oldest first. */
  runs(scheduleId: string, limit: number): ScheduleRun[];
  /** The newest `limit` runs of every schedule, oldest first. */
  recentRuns(limit: number): ScheduleRun[];
  /** Runs that have no status yet, oldest first. */
  openRuns(): ScheduleRun[];
  runByTurn(turnId: string): ScheduleRun | undefined;
}

/** the feed consumes this: every finished run, quiet ones included. kept: false when the turn was dropped (no_change). */
export interface RunFinished {
  scheduleId: string;
  runId: string;
  conversation: string;
  turnId?: string;
  kind: 'reminder' | 'task';
  title: string;
  status: RunStatus;
  summary: string;
  at: string;
  manual: boolean;
  kept: boolean;
}
