// A kept scheduled run's conversation is checkpointed a little later (180 s), so the
// run's result reaches the journal without waiting for the clock's checkpoint. A conversation still busy then (a turn
// runs or waits there) is tried again every 60 s, at most 10 times; a deleted one, or a closing host, is let be.

export const CHECKPOINT_AFTER_RUN_MS = 180_000;
export const CHECKPOINT_RETRY_MS = 60_000;
export const CHECKPOINT_RETRIES = 10;

export interface CheckpointSoonOptions {
  /** gone: deleted, or the host is closing; busy: a turn runs or waits there; idle: it can be checkpointed now. */
  state(conversation: string): 'gone' | 'busy' | 'idle';
  flush(conversation: string): void;
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
}

export class CheckpointSoon {
  readonly #o: CheckpointSoonOptions;
  /** One pending checkpoint per conversation: a later run starts its wait again. */
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(o: CheckpointSoonOptions) {
    this.#o = o;
  }

  /** A kept run ended in the conversation. */
  schedule(conversation: string): void {
    this.#wait(conversation, CHECKPOINT_AFTER_RUN_MS, 0);
  }

  close(): void {
    for (const timer of this.#timers.values()) (this.#o.clearTimeout ?? clearTimeout)(timer);
    this.#timers.clear();
  }

  #wait(conversation: string, ms: number, retries: number) {
    const pending = this.#timers.get(conversation);
    if (pending) (this.#o.clearTimeout ?? clearTimeout)(pending);
    const timer = (this.#o.setTimeout ?? setTimeout)(() => {
      this.#timers.delete(conversation);
      const state = this.#o.state(conversation);
      if (state === 'idle') this.#o.flush(conversation);
      else if (state === 'busy' && retries < CHECKPOINT_RETRIES)
        this.#wait(conversation, CHECKPOINT_RETRY_MS, retries + 1);
    }, ms);
    (timer as { unref?: () => void }).unref?.();
    this.#timers.set(conversation, timer);
  }
}
