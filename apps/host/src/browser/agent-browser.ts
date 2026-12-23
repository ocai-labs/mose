// The one browser as the agent's turns use it, across conversations. Each call, start to end: held behind a newer
// user message, the turn's lease (lease.ts: first come first served, whole turn), a site the guard blocks, the
// runner call with its abort, crash recovery, and the needs-user wait. The wait belongs to the conversation whose
// call hit it and outlives its turn, until the user hands the browser back (handBack) or replies there; it keeps the
// lease for that conversation meanwhile. Notices go to the conversation that has the browser (main when none has).
import { MAIN, type NeedsUserReason } from '@mose/protocol';
import { type ToolOutcome, type TurnScope, textOutcome } from '../tools/host-tool.ts';
import type { BrowserGuard, GuardEvent } from './guard.ts';
import { type BrowserOwner, TurnBrowserLease } from './lease.ts';
import { needsUserLabel } from './needs-user.ts';
import {
  blockedSiteText,
  crashNotice,
  crashText,
  USER_MESSAGE_ENDED,
  USER_MESSAGE_HELD,
  WAITING_FOR_USER,
} from './notices.ts';
import type { RunnerClient } from './runner-client.ts';

/** The wait a conversation shows while the browser needs the user. */
export interface BrowserWaitInfo {
  reason: NeedsUserReason;
  text: string;
}

export interface AgentBrowserOptions {
  runner: RunnerClient;
  guard?: BrowserGuard;
  /** A conversation's wait changed (set by a call, cleared by a handback). */
  onWait(conversation: string, wait: BrowserWaitInfo | undefined): void;
  /** A user-facing notice for a conversation's chat. */
  notice(conversation: string, text: string): void;
  /** Who holds the browser now, as the console says. */
  holder(): 'agent' | 'user' | undefined;
  /** A conversation's title, for the busy answer a queued call gets. */
  title?(conversation: string): string;
  leaseTimeoutMs?: number;
  handBackAttempts?: number;
  handBackRetryMs?: number;
}

/** The promise's settling, or false once the signal aborts first. */
async function untilAborted(promise: Promise<unknown>, signal: AbortSignal): Promise<boolean> {
  promise.catch(() => {});
  if (signal.aborted) return false;
  let stop!: () => void;
  const aborted = new Promise<false>(resolve => {
    stop = () => resolve(false);
    signal.addEventListener('abort', stop, { once: true });
  });
  try {
    return await Promise.race([promise.then(() => true as const), aborted]);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

export class AgentBrowser {
  readonly #options: AgentBrowserOptions;
  readonly #lease: TurnBrowserLease;
  /** The conversation the browser waits in for the user, and why. One browser, so at most one. */
  #wait: { conversation: string; info: BrowserWaitInfo } | undefined;
  #guardEvent: { at: number; event: GuardEvent } | undefined;
  /** The runner still waits for the user for a conversation that was deleted. */
  #orphanWait = false;
  /**
   * The user held the browser with nothing waiting for them, and the runner still has the session it opened before
   * (every takeover makes the console's lease new, so that session's next action fails as "intervened"). `turn`: the
   * turn that had the browser at the handback, whose next action still meets the takeover so it looks at the page
   * again; any other turn's first call opens a fresh session first.
   */
  #stale: { turn: string | undefined } | undefined;
  /** The browser went down while a task had it, and the chat was told; no more notices until it is back. */
  #downNoticed = false;
  #closed = false;
  readonly #unguard: (() => void) | undefined;

  constructor(options: AgentBrowserOptions) {
    this.#options = options;
    this.#lease = new TurnBrowserLease(options.title);
    this.#unguard = options.guard?.subscribe(event => {
      this.#guardEvent = { at: Date.now(), event };
      const back = event.kind === 'restarted' || event.kind === 'reopened' || event.kind === 'recovered';
      this.#noticeCrash(event, back);
      if (back) options.runner.browserRestarted();
    });
  }

  /**
   * Tells the chat only of a crash that cut into a task holding the browser, and once while it stays down: the model
   * is told in its tool result as well. A browser that fails with no task on it (the tools restarting in the
   * background, a box that is not up) is only logged.
   */
  #noticeCrash(event: GuardEvent, back: boolean) {
    const conversation = this.#lease.holder;
    const notice = conversation && !this.#downNoticed ? crashNotice(event) : '';
    this.#downNoticed = !back && (this.#downNoticed || notice !== '');
    if (notice && conversation) this.#options.notice(conversation, notice);
  }

  /** The conversation the browser waits in for the user, if any. */
  get waitingConversation(): string | undefined {
    return this.#wait?.conversation;
  }
  /** The wait in this conversation, if the browser waits there. */
  waitingIn(conversation: string): BrowserWaitInfo | undefined {
    return this.#wait?.conversation === conversation ? this.#wait.info : undefined;
  }
  /** The conversation that has the browser now. */
  get owner(): string | undefined {
    return this.#lease.holder;
  }
  get tools() {
    return this.#options.runner.tools;
  }

  /** The turn ended: the browser is free for the next one, unless it waits for the user in this conversation. */
  turnEnded(owner: BrowserOwner) {
    this.#lease.release(owner, { keep: this.#wait?.conversation === owner.conversation });
  }

  /**
   * The conversation is gone (a deleted topic): its wait ends and the browser is free. The runner still waits for
   * the user, though: it is resumed now (best effort), or at the user's handback if the user holds the browser, so
   * the next conversation's call does not inherit the old wait.
   */
  forget(conversation: string) {
    if (this.#wait?.conversation === conversation) {
      this.#wait = undefined;
      if (this.#options.holder() === 'user') this.#orphanWait = true;
      else this.#resumeOrphan();
    }
    this.#lease.releaseConversation(conversation, { waiters: true });
  }

  /** The browser waits for nobody's turn any more (its conversation was deleted): a handback still resumes it. */
  get needsHandBack(): boolean {
    return this.#wait !== undefined || this.#orphanWait;
  }

  /**
   * No turn of the conversation runs (it waits for a slot, or nothing was resumed): a browser kept for it after a
   * handback goes to whoever waits, and its next turn takes it normally. Kept while the browser waits for the user.
   */
  letGo(conversation: string) {
    if (!this.waitingIn(conversation)) this.#lease.releaseKept(conversation);
  }

  async call(scope: TurnScope, tool: string, args: unknown): Promise<ToolOutcome> {
    if (this.waitingIn(scope.conversation)) return textOutcome(false, WAITING_FOR_USER, 'user_turn');
    // A call from before a new user message does not run: the model reads the message first.
    if (scope.heldByUserMessage()) return textOutcome(false, USER_MESSAGE_HELD, 'cancelled');
    const userSignal = scope.userSignal();
    const signal = AbortSignal.any([scope.signal, userSignal]);
    let leaseError: Error | undefined;
    const lease = this.#lease
      .acquire({ conversation: scope.conversation, turn: scope.turnId }, this.#options.leaseTimeoutMs)
      .catch(error => {
        leaseError = error as Error;
      });
    if (!(await untilAborted(lease, signal))) return textOutcome(false, USER_MESSAGE_HELD, 'cancelled');
    if (leaseError) return textOutcome(false, leaseError.message);
    if (this.#closed || !scope.current()) return textOutcome(false, 'Browser turn ended', 'cancelled');
    const guard = this.#options.guard;
    const block = guard?.blocked(args);
    if (block) return textOutcome(false, blockedSiteText(block));
    const offUntil = await guard?.off();
    if (offUntil !== undefined) return textOutcome(false, crashText({ kind: 'gave-up', restarts: 0, until: offUntil }));
    await this.#refresh(scope.turnId);
    guard?.noteCall(args);
    const startedAt = Date.now();
    const result = await this.#options.runner.call(tool, args, { signal });
    if (guard && !result.success && !result.needsUser && !signal.aborted) {
      await guard.check();
      if (guard.crashesSince(startedAt).length)
        return textOutcome(
          false,
          crashText(this.#guardEvent && this.#guardEvent.at >= startedAt ? this.#guardEvent.event : undefined),
        );
    }
    const texts = result.content.flatMap(part => (part.type === 'text' && part.text.trim() ? [part] : []));
    if (signal.aborted && !result.needsUser)
      return { success: false, content: [{ type: 'text', text: USER_MESSAGE_ENDED }, ...texts], status: 'cancelled' };
    if (result.needsUser) {
      // A wait the user caused by touching the browser (intervened) is one too, only the card is not the user's turn.
      this.#setWait(scope.conversation, {
        reason: result.needsUser,
        text: needsUserLabel(result.needsUser, result.detail),
      });
      return {
        success: false,
        content: texts.length ? texts : [{ type: 'text', text: WAITING_FOR_USER }],
        ...(result.detail?.control === 'intervened' ? {} : { status: 'user_turn' as const }),
      };
    }
    if (!result.success && !result.content.some(part => part.type === 'image' || part.text.trim()))
      return textOutcome(false, 'Browser tool failed');
    return {
      success: result.success,
      content: result.content,
      ...(result.thumbnail ? { thumbnail: result.thumbnail } : {}),
    };
  }

  /**
   * The user gave the browser back (the console says so after any takeover). A wait ends as in handBack; with none,
   * the runner's session is stale, and the next task's first call opens a fresh one (see #stale). Resolves with the
   * conversation whose wait ended, if any.
   */
  async userHandedBack(): Promise<string | undefined> {
    if (this.needsHandBack) return this.handBack();
    this.#stale = { turn: this.#lease.turn };
    return undefined;
  }

  /**
   * Gives the browser back to the agent. Resolves with the conversation that was waiting (its task continues), or
   * undefined when none was or control could not be returned (the wait then stays).
   */
  async handBack(): Promise<string | undefined> {
    const attempts = this.#options.handBackAttempts ?? 4;
    for (let attempt = 0; ; attempt++) {
      try {
        await this.#options.runner.resume();
        break;
      } catch {
        if (this.#closed) return undefined;
        if (attempt >= attempts - 1) {
          this.#options.notice(
            this.#wait?.conversation ?? this.#lease.holder ?? MAIN,
            'The browser is unavailable for now; control could not be returned to the agent.',
          );
          return undefined;
        }
        void this.#options.guard?.check();
        await this.#options.guard?.settled();
        await new Promise(next => setTimeout(next, this.#options.handBackRetryMs ?? 2000).unref?.());
      }
    }
    this.#orphanWait = false;
    this.#stale = undefined;
    const conversation = this.#wait?.conversation;
    if (conversation) this.#setWait(conversation, undefined);
    return conversation;
  }

  /** A chat reply in the conversation the browser waits in hands it back, unless the user still holds it. */
  async userReply(conversation: string): Promise<boolean> {
    if (!this.waitingIn(conversation) || this.#options.holder() === 'user') return false;
    return (await this.handBack()) !== undefined;
  }

  async close() {
    this.#closed = true;
    this.#unguard?.();
    this.#lease.close();
    await this.#options.runner.close();
  }

  #resumeOrphan() {
    this.#orphanWait = true;
    this.#options.runner.resume().then(
      () => {
        this.#orphanWait = false;
        this.#stale = undefined;
      },
      () => {
        // Still latched: the user's next handback tries again.
      },
    );
  }

  /**
   * A call of another turn than the one the takeover happened in: the runner opens a fresh session first (resume),
   * so the user's earlier use of the browser does not fail it. Not while the user holds the browser again: the call
   * then meets that takeover, and its handback resumes the runner anyway. Best effort: a runner that cannot resume
   * restarts, which opens a fresh session as well.
   */
  async #refresh(turn: string) {
    const stale = this.#stale;
    if (!stale || stale.turn === turn || this.#options.holder() === 'user') return;
    this.#stale = undefined;
    await this.#options.runner.resume().catch(() => {});
  }

  #setWait(conversation: string, info: BrowserWaitInfo | undefined) {
    this.#wait = info ? { conversation, info } : undefined;
    this.#options.onWait(conversation, info);
  }
}
