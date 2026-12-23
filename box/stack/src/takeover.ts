/** Takeover lock: exactly one side may send input to the browser at a time. */
export type Controller = 'agent' | 'user';

/** A browser failure must never leave the handback/user-input gate rejected. */
export async function createInputRelease({
  drain,
  page,
  call,
  heldKeys,
  heldButtons,
  log,
}: {
  drain: Promise<unknown>;
  page: { sessionId: string } | undefined;
  call: (method: string, params: Record<string, unknown>, sessionId: string) => Promise<unknown>;
  heldKeys: Map<string, Record<string, unknown>>;
  heldButtons: Set<string>;
  log: (text: string) => void;
}): Promise<void> {
  let failed = false;
  const attempt = (action: () => Promise<unknown>) =>
    Promise.resolve()
      .then(action)
      .catch(() => {
        failed = true;
      });
  try {
    await attempt(() => drain);
    if (page) {
      await attempt(() => call('Page.stopLoading', {}, page.sessionId));
      for (const params of heldKeys.values())
        await attempt(() => call('Input.dispatchKeyEvent', { ...params, type: 'keyUp' }, page.sessionId));
      for (const button of heldButtons)
        await attempt(() =>
          call('Input.dispatchMouseEvent', { type: 'mouseReleased', button, buttons: 0, x: 0, y: 0 }, page.sessionId),
        );
    }
  } finally {
    heldKeys.clear();
    heldButtons.clear();
    if (failed) {
      try {
        log('Browser unavailable while releasing agent input; cleared agent key state');
      } catch {
        /* The gate must also survive a failed logger. */
      }
    }
  }
}

export interface HandbackRecord {
  step: number;
  url: string;
  tookOverAt: number;
  returnedAt: number;
  text: string;
}

export class NotInControl extends Error {
  readonly actor: Controller;
  constructor(actor: Controller) {
    super(`${actor} is not in control of the browser`);
    this.actor = actor;
  }
}

export class TakeoverArbiter {
  #controller: Controller = 'agent';
  #step = 0;
  #epoch = 0;
  #since: { step: number; at: number } | undefined;
  #agentWaiters: ((record: HandbackRecord) => void)[] = [];
  readonly records: HandbackRecord[] = [];

  get controller(): Controller {
    return this.#controller;
  }
  get step(): number {
    return this.#step;
  }
  get epoch(): number {
    return this.#epoch;
  }
  assertLease(epoch: number): void {
    this.assert('agent');
    if (epoch !== this.#epoch) throw new NotInControl('agent');
  }
  /** The agent step at which the user took over, while the user holds the browser. */
  get takeoverStep(): number | undefined {
    return this.#since?.step;
  }

  /** Agent-side step counter; the handback record names the step the user interrupted. */
  nextStep(): number {
    return ++this.#step;
  }

  /** Throws unless `actor` currently holds the browser. Every input path calls this first. */
  assert(actor: Controller): void {
    if (actor !== this.#controller) throw new NotInControl(actor);
  }

  takeover(now = Date.now()): boolean {
    if (this.#controller === 'user') return false;
    this.#controller = 'user';
    this.#epoch++;
    this.#since = { step: this.#step, at: now };
    return true;
  }

  release(url: string, now = Date.now()): HandbackRecord | undefined {
    if (this.#controller !== 'user' || !this.#since) return undefined;
    const { step, at } = this.#since;
    const record = {
      step,
      url,
      tookOverAt: at,
      returnedAt: now,
      text: `You took control at step ${step} and returned it on ${url}`,
    };
    this.#controller = 'agent';
    this.#since = undefined;
    this.records.push(record);
    if (this.records.length > 50) this.records.shift();
    for (const resolve of this.#agentWaiters.splice(0)) resolve(record);
    return record;
  }

  /** Resolves with the handback record at the next release. */
  nextHandback(): Promise<HandbackRecord> {
    return new Promise(resolve => this.#agentWaiters.push(resolve));
  }
}
