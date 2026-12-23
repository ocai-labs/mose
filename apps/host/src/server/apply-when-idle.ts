// Some settings reach a component only when it restarts: today the box's Chromium, which reads its policy files only
// when it starts (browser/policy.ts). applyWhenIdle waits until the agent is idle (no turn, no scheduled run due
// within a minute, nobody has taken over the browser) and then restarts it. Several requests for the same component
// merge into one restart; one that fails is tried again later.

export interface ApplyWhenIdleOptions {
  /** Why now is not a good time (a turn, a scheduled run due soon, a takeover); undefined when the agent is idle. */
  busy: () => string | undefined;
  /** Restarts per component; false when the restart failed. */
  restarts: Record<string, () => Promise<boolean>>;
  /** How often a waiting request looks again; 5 s by default. */
  pollMs?: number;
  /** How long after a failed restart before the next try; 1 minute by default. */
  retryMs?: number;
  log?: (line: string) => void;
}

export class ApplyWhenIdle {
  readonly #options: ApplyWhenIdleOptions;
  /** Component → the reasons waiting for its restart. */
  readonly #waiting = new Map<string, Set<string>>();
  readonly #retryAt = new Map<string, number>();
  readonly #listeners = new Set<(component: string, pending: boolean) => void>();
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** The component restarting now. */
  #running: string | undefined;
  #closed = false;

  constructor(options: ApplyWhenIdleOptions) {
    this.#options = options;
  }

  /** Asks for `component` to restart once the agent is idle. A request while one waits joins it. */
  applyWhenIdle(component: string, reason: string) {
    if (this.#closed) return;
    if (!this.#options.restarts[component]) throw new Error(`Nothing restarts ${component}`);
    const reasons = this.#waiting.get(component);
    if (reasons) {
      reasons.add(reason);
      return;
    }
    const wasPending = this.pending(component);
    this.#waiting.set(component, new Set([reason]));
    this.#options.log?.(`[idle] ${component} restarts when the agent is idle (${reason})`);
    if (!wasPending) this.#emit(component, true);
    this.#schedule(0);
  }

  /** A restart waits for this component or is under way (Settings: "Applies when the agent is idle"). */
  pending(component: string): boolean {
    return this.#waiting.has(component) || this.#running === component;
  }

  subscribe(listener: (component: string, pending: boolean) => void) {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** Looks now instead of at the next poll (a turn just ended). */
  poke() {
    if (this.#waiting.size) this.#schedule(0);
  }

  close() {
    this.#closed = true;
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  #emit(component: string, pending: boolean) {
    for (const listener of this.#listeners) {
      try {
        listener(component, pending);
      } catch {
        /* a listener's failure does not stop the restart */
      }
    }
  }

  #schedule(ms: number) {
    if (this.#closed || this.#running !== undefined) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.#tick(), ms);
    this.#timer.unref?.();
  }

  async #tick() {
    this.#timer = undefined;
    if (this.#closed || this.#running !== undefined || !this.#waiting.size) return;
    const busy = this.#options.busy();
    if (busy) {
      this.#schedule(this.#options.pollMs ?? 5000);
      return;
    }
    const now = Date.now();
    const component = [...this.#waiting.keys()].find(name => (this.#retryAt.get(name) ?? 0) <= now);
    if (!component) {
      const next = Math.min(...[...this.#waiting.keys()].map(name => this.#retryAt.get(name) ?? now));
      this.#schedule(Math.max(next - now, this.#options.pollMs ?? 5000));
      return;
    }
    const reasons = this.#waiting.get(component)!;
    // Requests made during the restart are not covered by it: they wait for another one.
    this.#waiting.delete(component);
    this.#running = component;
    let done = false;
    try {
      this.#options.log?.(`[idle] restarting ${component} (${[...reasons].join(', ')})`);
      done = await this.#options.restarts[component]!();
    } catch (error) {
      this.#options.log?.(`[idle] ${component}: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.#running = undefined;
    if (this.#closed) return;
    if (done) {
      this.#retryAt.delete(component);
      if (!this.#waiting.has(component)) this.#emit(component, false);
    } else {
      this.#options.log?.(`[idle] could not restart ${component}; trying again later`);
      const again = this.#waiting.get(component);
      this.#waiting.set(component, again ? new Set([...reasons, ...again]) : reasons);
      this.#retryAt.set(component, Date.now() + (this.#options.retryMs ?? 60_000));
    }
    if (this.#waiting.size) this.#schedule(0);
  }
}

/** A scheduled run due sooner than this keeps the agent busy. */
export const DUE_SOON_MS = 60_000;

/**
 * Why the agent is not idle, or undefined: a turn runs (or waits for its slot) in any conversation, the user has taken
 * over the browser, or an active schedule's next run is due within a minute.
 */
export function agentBusy(
  {
    conversations,
    holder,
    schedules,
  }: {
    conversations: readonly { busy: boolean }[];
    holder: string | undefined;
    schedules: readonly { status: string; nextAt?: string | undefined }[];
  },
  now = Date.now(),
): string | undefined {
  if (conversations.some(conversation => conversation.busy)) return 'a turn is running';
  if (holder === 'user') return 'the browser is taken over';
  const due = schedules.some(
    schedule => schedule.status === 'active' && schedule.nextAt && Date.parse(schedule.nextAt) - now < DUE_SOON_MS,
  );
  return due ? 'a scheduled run is due' : undefined;
}
