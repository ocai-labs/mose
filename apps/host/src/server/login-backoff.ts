// Sign-in attempts from other machines (LAN access), counted per address in memory: after FREE_TRIES wrong passwords
// each next try waits twice as long as the one before (1 s up to MAX_WAIT_S), and one address has one try running at
// a time, so a device on the network cannot run argon2 guesses in bulk. The right password, or QUIET_MS without a try,
// forgets the address; a restart forgets them all. This computer's own (loopback) sign-ins are never counted.

const FREE_TRIES = 5;
const MAX_WAIT_S = 300;
const QUIET_MS = 15 * 60_000;
/** Addresses remembered at most (the oldest go first). */
const MAX_ADDRESSES = 1000;

interface Tries {
  failures: number;
  /** Epoch ms before which the next try is refused. */
  until: number;
  last: number;
  busy: boolean;
}

export class LoginBackoff {
  readonly #now: () => number;
  readonly #tries = new Map<string, Tries>();

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /** 0: `address` may try now (its try is running until settle); else the seconds to wait. */
  take(address: string): number {
    const now = this.#now();
    let tries = this.#tries.get(address);
    if (tries && now - tries.last > QUIET_MS && !tries.busy) {
      this.#tries.delete(address);
      tries = undefined;
    }
    if (tries?.busy) return Math.max(1, Math.ceil((tries.until - now) / 1000));
    if (tries && tries.until > now) return Math.ceil((tries.until - now) / 1000);
    if (!tries) {
      if (this.#tries.size >= MAX_ADDRESSES) this.#tries.delete(this.#tries.keys().next().value!);
      tries = { failures: 0, until: 0, last: now, busy: false };
      this.#tries.set(address, tries);
    }
    tries.busy = true;
    tries.last = now;
    return 0;
  }

  /** The try ended: a wrong password counts, the right one forgets the address, anything else (a bad body) neither. */
  settle(address: string, result: 'wrong' | 'right' | 'none') {
    const tries = this.#tries.get(address);
    if (!tries) return;
    tries.busy = false;
    if (result === 'right') {
      this.#tries.delete(address);
      return;
    }
    if (result === 'none') return;
    tries.failures++;
    const now = this.#now();
    tries.last = now;
    const over = tries.failures - FREE_TRIES;
    if (over >= 0) tries.until = now + Math.min(2 ** over, MAX_WAIT_S) * 1000;
  }
}
