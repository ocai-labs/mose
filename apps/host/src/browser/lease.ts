// One browser, one turn at a time, first come first served: the owner is a
// conversation's turn, and it keeps the browser for the whole turn. While the browser waits for the user in that
// conversation the lease stays with the conversation (`keep`), and its next turn (the one a handback starts) takes it
// over. Calls of one turn that queue together are let through together. A call that waits longer than the timeout
// is told who has the browser.

export interface BrowserOwner {
  conversation: string;
  turn: string;
}

interface Holder {
  conversation: string;
  /** undefined: kept for the conversation (a wait), so its next turn takes it. */
  turn: string | undefined;
}

interface Waiter extends BrowserOwner {
  resolve(): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

export const LEASE_TIMEOUT_MS = 60_000;

export class TurnBrowserLease {
  readonly #title: (conversation: string) => string;
  #holder: Holder | undefined;
  #waiters: Waiter[] = [];
  #closed = false;

  /** `title`: how the busy answer names the conversation that has the browser. */
  constructor(title: (conversation: string) => string = conversation => conversation) {
    this.#title = title;
  }

  /** The conversation that has the browser now. */
  get holder(): string | undefined {
    return this.#holder?.conversation;
  }
  /** The turn that has the browser now (undefined while it is kept for a conversation, or free). */
  get turn(): string | undefined {
    return this.#holder?.turn;
  }

  /** Resolves once the turn has the browser; rejects after `timeoutMs` in the queue, naming who has it. */
  acquire(owner: BrowserOwner, timeoutMs = LEASE_TIMEOUT_MS): Promise<void> {
    if (this.#closed) return Promise.reject(new Error('The browser is shutting down.'));
    const holder = this.#holder;
    if (holder?.conversation === owner.conversation && (holder.turn === undefined || holder.turn === owner.turn)) {
      holder.turn = owner.turn;
      return Promise.resolve();
    }
    if (!holder) {
      this.#holder = { ...owner };
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        ...owner,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.#waiters = this.#waiters.filter(item => item !== waiter);
          const by = this.#holder ? this.#title(this.#holder.conversation) : undefined;
          reject(
            new Error(
              `${by ? `The browser is in use by “${by}”` : 'The browser is in use by another conversation'}. ` +
                'Try again later or work on something else.',
            ),
          );
        }, timeoutMs),
      };
      this.#waiters.push(waiter);
    });
  }

  /**
   * The turn ended. Its queued calls are refused; the browser goes to the next in line, unless `keep` (the browser
   * waits for the user in this conversation), which holds it for the conversation's next turn.
   */
  release(owner: BrowserOwner, { keep = false }: { keep?: boolean } = {}) {
    this.#dropWaiters(waiter => waiter.conversation === owner.conversation && waiter.turn === owner.turn);
    const holder = this.#holder;
    if (holder?.conversation !== owner.conversation || (holder.turn !== undefined && holder.turn !== owner.turn))
      return;
    if (keep) {
      holder.turn = undefined;
      return;
    }
    this.#next();
  }

  /** The conversation no longer needs the browser at all (its wait ended with no turn running, or it was deleted). */
  releaseConversation(conversation: string, { waiters = false }: { waiters?: boolean } = {}) {
    if (waiters) this.#dropWaiters(waiter => waiter.conversation === conversation);
    if (this.#holder?.conversation === conversation) this.#next();
  }

  /** The browser kept for the conversation (no turn of it holds it) goes to whoever waits. */
  releaseKept(conversation: string) {
    if (this.#holder?.conversation === conversation && this.#holder.turn === undefined) this.#next();
  }

  close() {
    this.#closed = true;
    this.#holder = undefined;
    this.#dropWaiters(() => true, 'The browser is shutting down.');
  }

  #next() {
    this.#holder = undefined;
    const next = this.#waiters.shift();
    if (!next) return;
    clearTimeout(next.timer);
    this.#holder = { conversation: next.conversation, turn: next.turn };
    next.resolve();
    // A model can issue several browser calls of one step together: they all go.
    const sameTurn = this.#waiters.filter(item => item.conversation === next.conversation && item.turn === next.turn);
    this.#waiters = this.#waiters.filter(item => !sameTurn.includes(item));
    for (const waiter of sameTurn) {
      clearTimeout(waiter.timer);
      waiter.resolve();
    }
  }

  #dropWaiters(match: (waiter: Waiter) => boolean, reason = 'Browser turn ended') {
    for (const waiter of this.#waiters.filter(match)) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(reason));
    }
    this.#waiters = this.#waiters.filter(waiter => !match(waiter));
  }
}
