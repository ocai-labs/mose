// The host's maintenance clock: one timer, ticking every minute. Each tick lets every conversation's window (and
// checkpoint) look at the time, then starts the memory consolidation when scheduler.ts says it is due and a model is
// set up. A tick never throws: one part failing is logged and the rest still run.
import type { ConsolidationReport } from './consolidate.ts';
import { consolidationDue, maintenanceDay, maintenancePolicy } from './scheduler.ts';

/** Something that acts on the clock: a conversation's window or checkpoint. Its own errors are its own. */
export interface Ticking {
  tick(now: number): unknown;
}

export interface MaintenanceDeps {
  now?: () => Date;
  setInterval?: typeof setInterval;
  clearInterval?: typeof clearInterval;
  /** Every conversation's window, ticked every minute. */
  windows(): Ticking[];
  /** Every conversation's checkpoint, on the same tick. */
  checkpoints?(): Ticking[];
  /** A conversation is in a turn. */
  busy(): boolean;
  inboxCount(): number;
  /** A model is set up; without one there is no consolidation. */
  hasModel(): boolean;
  /** ISO time of the last consolidation that ran through (kept in main's meta). */
  lastRun(): string | undefined;
  setLastRun(at: string): void;
  /** Resolves with how the run ended (consolidate.ts); it may also reject. */
  consolidate(signal: AbortSignal): Promise<Pick<ConsolidationReport, 'outcome' | 'removed'>>;
  log(line: string): void;
}

export const TICK_MS = 60_000;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export class Maintenance {
  #deps: MaintenanceDeps;
  #now: () => Date;
  #timer: ReturnType<typeof setInterval> | undefined;
  #lastActivity: number;
  #lastAttempt = Number.NEGATIVE_INFINITY;
  #running: AbortController | undefined;
  /** The running consolidation, settled (it never rejects). */
  #task: Promise<void> | undefined;
  #closed = false;
  /** The maintenance day a finished run cleared nothing from the inbox (scheduler.ts: no inbox trigger that day). */
  #inboxStuckDay: string | undefined;

  constructor(deps: MaintenanceDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? (() => new Date());
    // A host that just started counts as just used: the first consolidation waits the idle time out.
    this.#lastActivity = this.#now().getTime();
  }

  /** Starts the one-minute timer. */
  start(): void {
    if (this.#timer || this.#closed) return;
    const timer = (this.#deps.setInterval ?? setInterval)(() => void this.tick(), TICK_MS);
    (timer as { unref?: () => void }).unref?.();
    this.#timer = timer;
  }

  /** The user did something: the idle clock starts again. */
  touch(now = this.#now().getTime()): void {
    this.#lastActivity = now;
  }

  /** A consolidation is running. */
  get running(): boolean {
    return this.#running !== undefined;
  }

  /** One tick: the windows, the checkpoints, then the consolidation if it is due (awaited, so tests can wait on it). */
  async tick(): Promise<void> {
    if (this.#closed) return;
    const now = this.#now();
    this.#fanOut('window', () => this.#deps.windows(), now.getTime());
    const { checkpoints } = this.#deps;
    if (checkpoints) this.#fanOut('checkpoint', () => checkpoints.call(this.#deps), now.getTime());
    let reason: ReturnType<typeof consolidationDue>;
    try {
      if (this.running || !this.#deps.hasModel()) return;
      reason = consolidationDue({
        now,
        lastActivity: this.#lastActivity,
        lastAttempt: this.#lastAttempt,
        running: this.running,
        busy: this.#deps.busy(),
        inboxCount: this.#deps.inboxCount(),
        lastRun: this.#deps.lastRun(),
        inboxStuckDay: this.#inboxStuckDay,
      });
    } catch (error) {
      this.#deps.log(`[memory] Could not check the maintenance schedule: ${message(error)}`);
      return;
    }
    if (!reason) return;
    const task = this.#consolidate(reason, now);
    this.#task = task;
    await task;
  }

  /** Stops the timer and aborts a running consolidation; resolves once it has stopped (an aborted consolidation
   * writes nothing). */
  close(): Promise<void> {
    this.#closed = true;
    if (this.#timer) (this.#deps.clearInterval ?? clearInterval)(this.#timer);
    this.#timer = undefined;
    this.#running?.abort();
    return this.#running && this.#task ? this.#task : Promise.resolve();
  }

  /** Ticks each one; a throw or a rejection is logged and the others still tick. */
  #fanOut(kind: string, list: () => Ticking[], now: number) {
    const failed = (error: unknown) => this.#deps.log(`[memory] A ${kind} tick failed: ${message(error)}`);
    let all: Ticking[];
    try {
      all = list();
    } catch (error) {
      return failed(error);
    }
    for (const each of all) {
      try {
        const result = each.tick(now);
        if (result instanceof Promise) result.catch(failed);
      } catch (error) {
        failed(error);
      }
    }
  }

  async #consolidate(reason: 'daily' | 'inbox', now: Date) {
    const controller = new AbortController();
    this.#running = controller;
    this.#lastAttempt = now.getTime();
    this.#deps.log(`[memory] Consolidation started (${reason === 'daily' ? 'daily' : 'inbox is full'})`);
    const failed = (why: string) =>
      this.#deps.log(
        `[memory] Consolidation failed: ${why}; next try in ${maintenancePolicy.retryMinutes} minutes at the earliest`,
      );
    try {
      const result = await this.#deps.consolidate(controller.signal);
      // An aborted run or one whose routing failed is not the day's run: the retry pause applies, nothing is recorded.
      if (controller.signal.aborted || result.outcome === 'aborted')
        this.#deps.log('[memory] Consolidation stopped: the host is closing');
      else if (result.outcome === 'route-failed') failed('the routing call failed');
      else {
        // The start time: what the run consolidated is what had come in by then.
        this.#deps.setLastRun(now.toISOString());
        if (result.removed === 0) this.#inboxStuckDay = maintenanceDay(now);
        this.#deps.log(`[memory] Consolidation done in ${Math.round((this.#now().getTime() - now.getTime()) / 1000)}s`);
      }
    } catch (error) {
      if (controller.signal.aborted) this.#deps.log('[memory] Consolidation stopped: the host is closing');
      else failed(message(error));
    } finally {
      if (this.#running === controller) this.#running = undefined;
    }
  }
}
