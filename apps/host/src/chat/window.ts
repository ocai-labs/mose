// A conversation's context window (the host owns the context). The model is sent
// the frozen system prompt and the stored messages from the window's start, not the whole history. When the policy
// says so (window-policy.ts), the window rotates, only before a turn starts (never for a message steered into a
// running turn, only for the fuse when the turn continues a browser task: a hand-back, or a reply while the
// browser waits, so the task keeps its tool context, and only for the hard threshold or the fuse before a turn the host
// starts itself, so a scheduled run does not make the user's conversation tidy up for idleness or at 50%):
// - the old window is summarised into the journal (the checkpoint flush). Every checkpoint of the conversation since
//   the window started counts, whoever started it (the window, a turn's end, the maintenance clock): their summaries
//   are kept (the newest, within SUMMARY_CHARS) and, when the newest covers every message, nothing more is needed;
//   otherwise the turn waits for a new one, showing TIDYING;
// - one handoff message (the summaries, today's and yesterday's journal) and the last 10 completed messages are
//   appended to the stored messages, and the window's start moves to the handoff (handoff.ts);
// - the system prompt is frozen again (memory's resident files as they are now), and a divider item with the summary
//   goes to pages. The divider sits above the messages that start the new window: the turn's inputs (and those sent
//   while it waited) are moved below it, and pages get the conversation again (rotated()).
// The state lives in the conversation's meta under `window`, the frozen prompt under `window_prompt` (written only when
// a window starts), so a restart keeps the window; the full history stays in the transcript, and pages still page
// back to the oldest items. Once closed (the topic was deleted, or the host closes), a window writes nothing more.
import { randomUUID } from 'node:crypto';
import type { ChatItem, ServerMessage } from '@mose/protocol';
import type { ModelMessage } from 'ai';
import { localDate } from '../shared/time.ts';
import { estimateTokens, type TokenSize, tokenSize } from '../shared/tokens.ts';
import { completedMessages, FALLBACK_SUMMARY, handoffMessage, tailMessages, windowSummary } from './handoff.ts';
import type { ConversationStore } from './transcript.ts';
import {
  decideWindow,
  defaultWindowPolicy,
  type PolicyPoint,
  type RotationReason,
  type WindowDecision,
  type WindowPolicyConfig,
} from './window-policy.ts';

/** What a Conversation asks of its window. */
export interface TurnWindow {
  /** The system prompt, frozen for the window (built at its start from memory's resident files). */
  instructions(): string;
  /** The stored model messages from the window's start. */
  messages(): ModelMessage[];
  /**
   * A turn (user- or host-started) is about to start with these inputs: rotates first if due. `wait`: the turn waits
   * for the summary (its inputs wait as pending meanwhile) and shows `notice`. Never called for steered messages.
   * `inputIds`: the items that start the turn (its user messages, a run's header): they move below the divider.
   * `task`: the turn continues a browser task (a hand-back, or a reply while the browser waits): only the fuse rotates.
   * `host`: the host starts the turn itself (nobody wrote into it): only the hard threshold or the fuse rotates.
   */
  beforeTurn(
    now: number,
    inputIds?: readonly string[],
    options?: { task?: boolean; host?: boolean },
  ): { wait?: Promise<void>; notice?: string };
  /** A model step finished: its input tokens, and how many messages fitToBudget dropped from it. */
  stepUsage(inputTokens: number | undefined, dropped: number): void;
  /** What the steps so far have used (taken when a host turn starts). */
  usage(): WindowUsage;
  /** Puts the usage back as it was (a dropped host turn: what it used no longer counts). */
  restoreUsage(usage: WindowUsage): void;
  /** A turn ended (no turn runs now): may start preparing the summary. */
  turnEnded(info: { turnId: string; failed: boolean; now: number }): void;
  /** The maintenance clock: may start preparing the summary while idle. */
  tick(now: number): void;
  /** The conversation closed: a summary being prepared is abandoned, and nothing more is written. */
  close(): void;
}

/** A checkpoint's summary, through the last transcript message (seq) the summarised part covered. */
export interface Flushed {
  summary: string;
  at: string;
  throughSeq: number;
}

/** The checkpoint writer (memory/checkpoint.ts), as the window uses it. */
export interface WindowCheckpoints {
  /** Summarise everything not yet checkpointed in this conversation into the journal (joins a running flush). */
  flush(conversation: string, o: { signal: AbortSignal }): Promise<Flushed | undefined>;
  /** Every successful flush, whoever started it; returns the unsubscribe. */
  onFlushed(listener: (conversation: string, result: Flushed) => void): () => void;
  windowStarted(conversation: string, startSeq: number): void;
}

/** A day's journal text, '' if none. */
export interface WindowJournal {
  read(date: string): string;
}

/** The part of the window's state that steps and turn ends change. */
export interface WindowUsage {
  used?: number;
  lastTurnUsage?: number;
  fuse: boolean;
}

/** Stored in the conversation's meta under `window`. */
export interface WindowState {
  /** The seq of the window's first model message (0: from the very start). */
  startSeq: number;
  startedAt: string;
  /** Chat items after this seq are the window's (the next handoff's messages come from them). */
  itemSeq: number;
  /** Input tokens of the window's latest model step. */
  used?: number;
  /** The usage when the last turn ended. */
  lastTurnUsage?: number;
  /** Checkpoint summaries journaled since the window started, oldest first (the newest kept, within SUMMARY_CHARS). */
  summaries?: Flushed[];
  /** fitToBudget dropped messages, or a step reached the fuse ratio: rotate before the next turn. */
  fuse: boolean;
}

/** What the window needs from its conversation. */
export interface WindowHost {
  store: ConversationStore;
  emit(message: ServerMessage): void;
  /** A turn runs or waits in the conversation. */
  busy(): boolean;
  /** Builds the system prompt now (frozen at each window start). */
  instructions(): string;
  /**
   * A new window started: its context use is now about `tokens` (prompt, handoff and tail); `reordered`: items were
   * moved below the divider, so pages need the conversation again.
   */
  rotated?(info: { tokens: number; reordered: boolean }): void;
}

export interface WindowOptions {
  /** The model's context window in tokens (read at each use: it follows the model). */
  contextWindow: TokenSize;
  policy?: Readonly<WindowPolicyConfig>;
  checkpoints: WindowCheckpoints;
  journal: WindowJournal;
  /** How long a turn waits for the summary before rotating without one (default 2 minutes). */
  flushTimeoutMs?: number;
  /** The host is closing: every window stops (its summary call is abandoned). */
  signal?: AbortSignal;
  log?(line: string): void;
}

export const WINDOW_KEY = 'window';
/** The meta key of the window's frozen system prompt. */
export const WINDOW_PROMPT_KEY = 'window_prompt';
export const TIDYING = 'Tidying up the earlier conversation…';
/** The summaries a window keeps for its handoff: the newest, within this many characters (at least one). */
export const SUMMARY_CHARS = 6000;
const FLUSH_TIMEOUT_MS = 120_000;
const DAY_MS = 86_400_000;

function validState(value: unknown): value is WindowState {
  const state = value as Partial<WindowState> | undefined;
  return (
    typeof state?.startSeq === 'number' &&
    typeof state.startedAt === 'string' &&
    typeof state.itemSeq === 'number' &&
    typeof state.fuse === 'boolean' &&
    (state.summaries === undefined || Array.isArray(state.summaries))
  );
}

const textOf = (message: ModelMessage): string =>
  typeof message.content === 'string'
    ? message.content
    : message.content.map(part => ('text' in part && typeof part.text === 'string' ? part.text : '')).join('\n');

export class ConversationWindow implements TurnWindow {
  readonly #host: WindowHost;
  readonly #options: WindowOptions;
  readonly #policy: Readonly<WindowPolicyConfig>;
  readonly #closed = new AbortController();
  readonly #stop: AbortSignal;
  readonly #unsubscribe: () => void;
  readonly #onClosed: (() => void) | undefined;
  #state: WindowState;
  /** The frozen system prompt; undefined until the window's first turn when it could not be built at its start. */
  #prompt: string | undefined;
  #preparing: Promise<void> | undefined;
  #rotating: Promise<void> | undefined;
  /** The newest message seq a flush was tried for (even one that wrote nothing): it is not tried again. */
  #attempted: number | undefined;

  constructor(host: WindowHost, options: WindowOptions, onClosed?: () => void) {
    this.#host = host;
    this.#options = options;
    this.#onClosed = onClosed;
    this.#policy = options.policy ?? defaultWindowPolicy;
    this.#stop = options.signal ? AbortSignal.any([this.#closed.signal, options.signal]) : this.#closed.signal;
    const stored = this.#load();
    this.#state = stored ?? { startSeq: 0, startedAt: new Date().toISOString(), itemSeq: 0, fuse: false };
    if (stored) this.#prompt = this.#loadPrompt();
    else {
      this.#prompt = this.#build();
      this.#save();
      this.#savePrompt();
    }
    let unsubscribe = () => {};
    try {
      unsubscribe = options.checkpoints.onFlushed((conversation, result) => {
        if (conversation === host.store.id) this.#flushed(result);
      });
    } catch (error) {
      this.#log(`[window] listening for checkpoints failed: ${error instanceof Error ? error.message : error}`);
    }
    this.#unsubscribe = unsubscribe;
  }

  /** The window as stored (for tests and diagnostics). */
  get state(): Readonly<WindowState> {
    return this.#state;
  }

  instructions(): string {
    if (this.#prompt === undefined) {
      this.#prompt = this.#host.instructions();
      this.#savePrompt();
    }
    return this.#prompt;
  }

  messages(): ModelMessage[] {
    return this.#host.store.messagesFrom(this.#state.startSeq);
  }

  beforeTurn(
    now: number,
    inputIds: readonly string[] = [],
    { task = false, host = false }: { task?: boolean; host?: boolean } = {},
  ): { wait?: Promise<void>; notice?: string } {
    if (this.#stopped) return {};
    if (this.#rotating) return { wait: this.#rotating, notice: TIDYING };
    const decision = this.#decide('userSend', now, false);
    if (decision.action !== 'rotate') return {};
    const { reason } = decision;
    // A browser task that continues keeps its window (a new one would lose the task's tool calls); the fuse still
    // rotates, since the model could not take the window any more.
    if (task && reason !== 'fuse') return {};
    // A turn the host starts itself does not tidy up the user's conversation for idleness or at 50%.
    if (host && reason !== 'fuse' && reason !== 'hard') return {};
    const last = this.#host.store.lastMessageSeq();
    // Nothing new since the last try: rotating needs no wait (a failed summary is not tried twice for the same part).
    if (this.#isPrepared() || (!this.#preparing && this.#attempted === last)) {
      this.#rotate(reason, new Set([...inputIds, ...this.#pendingIds()]));
      return {};
    }
    const rotation = (async () => {
      await this.#prepare();
      // A summary prepared while a turn ran does not cover that turn: one more pass for what came after it.
      if (!this.#isPrepared()) await this.#prepare();
      if (this.#stopped) return;
      // The turn's inputs (and any sent meanwhile) wait as pending: they start the new window, not its tail.
      this.#rotate(reason, new Set([...inputIds, ...this.#pendingIds()]));
    })().finally(() => {
      this.#rotating = undefined;
    });
    this.#rotating = rotation;
    return { wait: rotation, notice: TIDYING };
  }

  stepUsage(inputTokens: number | undefined, dropped: number): void {
    if (this.#stopped) return;
    const state = this.#state;
    const window = tokenSize(this.#options.contextWindow);
    if (inputTokens) {
      state.used = inputTokens;
      if (window > 0 && inputTokens / window >= this.#policy.autoCompactRatio) state.fuse = true;
    }
    if (dropped > 0) state.fuse = true;
    this.#save();
  }

  usage(): WindowUsage {
    const { used, lastTurnUsage, fuse } = this.#state;
    return { ...(used !== undefined ? { used } : {}), ...(lastTurnUsage !== undefined ? { lastTurnUsage } : {}), fuse };
  }

  restoreUsage({ used, lastTurnUsage, fuse }: WindowUsage): void {
    if (this.#stopped) return;
    const state = this.#state;
    if (used === undefined) delete state.used;
    else state.used = used;
    if (lastTurnUsage === undefined) delete state.lastTurnUsage;
    else state.lastTurnUsage = lastTurnUsage;
    state.fuse = fuse;
    this.#save();
  }

  turnEnded({ failed, now }: { turnId: string; failed: boolean; now: number }): void {
    if (this.#stopped) return;
    const state = this.#state;
    if (state.used !== undefined) state.lastTurnUsage = state.used;
    this.#save();
    // A failed turn (often the model or the network) does not start a summary call; the next turn still rotates.
    if (failed) return;
    this.#maybePrepare(this.#decide('turnEnd', now, this.#host.busy()));
  }

  tick(now: number): void {
    if (this.#stopped || this.#rotating || this.#host.busy()) return;
    this.#maybePrepare(this.#decide('timer', now, false));
  }

  close(): void {
    if (this.#closed.signal.aborted) return;
    this.#closed.abort();
    try {
      this.#unsubscribe();
    } catch {
      // Nothing more arrives once closed anyway (#flushed checks).
    }
    void this.settled().then(() => this.#onClosed?.());
  }

  /** Resolves once no summary is being prepared and no rotation runs (each is abandoned once the window stops). */
  async settled(): Promise<void> {
    while (this.#preparing || this.#rotating) await Promise.allSettled([this.#preparing, this.#rotating]);
  }

  // ----------------------------------------------------------------------------------------------------------

  get #stopped(): boolean {
    return this.#stop.aborted;
  }

  #decide(point: PolicyPoint, now: number, turnRunning: boolean): WindowDecision {
    const state = this.#state;
    const window = tokenSize(this.#options.contextWindow);
    const endedAt = this.#host.store.lastTurn()?.endedAt;
    return decideWindow(
      now,
      {
        idleSince: endedAt ? Date.parse(endedAt) : undefined,
        turnRunning,
        used: state.used ?? 0,
        window,
        lastTurnUsage: state.lastTurnUsage === undefined ? undefined : { used: state.lastTurnUsage, window },
        prepared: this.#isPrepared(),
        fuse: state.fuse,
      },
      point,
      this.#policy,
    );
  }

  #maybePrepare(decision: WindowDecision) {
    // A rotation due before the next turn also prepares now, while the just-finished part is fresh.
    if (decision.action === 'prepare' || decision.action === 'rotateBeforeNextTurn') void this.#prepare();
  }

  /** The newest summary covers every message of the window. */
  #isPrepared(): boolean {
    const newest = this.#state.summaries?.at(-1);
    return newest !== undefined && newest.throughSeq >= this.#host.store.lastMessageSeq();
  }

  /** The window's summaries as one text, oldest first; undefined when there is none. */
  #summary(): string | undefined {
    const summaries = this.#state.summaries ?? [];
    return summaries.length ? summaries.map(each => each.summary).join('\n\n') : undefined;
  }

  /**
   * A checkpoint of this conversation was journaled (by this window or anyone else). It counts for this window unless
   * it covered only an older one (a flush that ended after the rotation: the journal has it).
   */
  #flushed(result: Flushed) {
    if (this.#stopped) return;
    const summary = result.summary?.trim();
    if (!summary || typeof result.throughSeq !== 'number' || result.throughSeq < this.#state.startSeq) return;
    const summaries = [...(this.#state.summaries ?? [])];
    if (summaries.some(each => each.at === result.at && each.throughSeq === result.throughSeq)) return;
    summaries.push({ summary, at: result.at, throughSeq: result.throughSeq });
    let chars = summaries.reduce((total, each) => total + each.summary.length, 0);
    while (summaries.length > 1 && chars > SUMMARY_CHARS) chars -= summaries.shift()!.summary.length;
    this.#state.summaries = summaries;
    this.#save();
  }

  #pendingIds(): Set<string> {
    try {
      return new Set(this.#host.store.pending().map(input => input.id));
    } catch {
      return new Set();
    }
  }

  /** Summarises what is not yet checkpointed (one flush at a time); never throws. */
  #prepare(): Promise<void> {
    if (this.#preparing) return this.#preparing;
    const store = this.#host.store;
    const through = store.lastMessageSeq();
    if (this.#isPrepared() || this.#attempted === through || this.#stopped) return Promise.resolve();
    const startSeq = this.#state.startSeq;
    this.#preparing = (async () => {
      const result = await this.#flush();
      // A window that stopped or rotated meanwhile has nothing to keep from it.
      if (this.#stopped || this.#state.startSeq !== startSeq) return;
      if (result) this.#flushed(result);
      // A flush already running (joined here) may have covered less: then one more try may cover the rest.
      if (!result || result.throughSeq >= through) this.#attempted = through;
    })().finally(() => {
      this.#preparing = undefined;
    });
    return this.#preparing;
  }

  /** The checkpoint flush within the timeout; undefined when it fails, times out, stops or has nothing to say. */
  async #flush(): Promise<Flushed | undefined> {
    const timeoutMs = this.#options.flushTimeoutMs ?? FLUSH_TIMEOUT_MS;
    const timeout = new AbortController();
    const signal = AbortSignal.any([this.#stop, timeout.signal]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.#options.checkpoints.flush(this.#host.store.id, { signal }),
        new Promise<undefined>(resolve => {
          timer = setTimeout(() => {
            timeout.abort();
            this.#log('[window] the summary timed out; rotating without it');
            resolve(undefined);
          }, timeoutMs);
          // The host's exit does not wait for it.
          timer.unref?.();
          if (signal.aborted) resolve(undefined);
          signal.addEventListener('abort', () => resolve(undefined), { once: true });
        }),
      ]);
    } catch (error) {
      this.#log(`[window] the summary failed: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Starts the new window: the handoff and the tail appended, the start moved, the prompt refrozen, the divider shown.
   * `exclude`: user items that are this turn's inputs: they follow the new window's tail as themselves, and are moved
   * below the divider (a notice that landed while the turn waited stays in the old window, above it).
   */
  #rotate(reason: RotationReason, exclude: ReadonlySet<string>): void {
    const { store } = this.#host;
    const old = this.#state;
    const now = new Date();
    // The window's summaries; none when no flush gave one (the journal still has what was written).
    const summary = this.#summary();
    const journals = [localDate(now), localDate(now.getTime() - DAY_MS)].map(date => ({
      date,
      text: this.#readJournal(date),
    }));
    const handoff = handoffMessage(summary, journals);
    const after = store.itemsAfter(old.itemSeq);
    const windowItems = after.filter(({ item }) => !exclude.has(item.id));
    const moved = after.filter(({ item }) => exclude.has(item.id)).map(({ item }) => item.id);
    const tail = tailMessages(
      completedMessages(
        windowItems.map(({ item }) => item),
        exclude,
      ),
    );
    const item: ChatItem = {
      id: `window-${randomUUID()}`,
      kind: 'window',
      at: now.toISOString(),
      summary: windowSummary(summary ?? FALLBACK_SUMMARY),
    };
    const next: WindowState = { startSeq: 0, startedAt: now.toISOString(), itemSeq: old.itemSeq, fuse: false };
    const prompt = this.#build();
    store.transaction(() => {
      store.appendMessages(undefined, [handoff.message]);
      next.startSeq = store.lastMessageSeq();
      store.appendMessages(undefined, tail.messages);
      store.upsertItem(item);
      // The new window's items start at the divider; the turn's inputs follow it.
      next.itemSeq = store.itemSeq(item.id) ?? next.itemSeq;
      store.moveItemsToEnd(moved);
      store.setJson(WINDOW_KEY, next);
      store.setMeta(WINDOW_PROMPT_KEY, prompt);
    });
    this.#state = next;
    this.#prompt = prompt;
    this.#attempted = undefined;
    this.#log(
      `[window] ${store.id}: new window (${reason}) from message ${next.startSeq}` +
        `${handoff.truncated || tail.truncated ? ', handoff truncated' : ''}`,
    );
    this.#host.emit({ t: 'chat.item', item });
    const tokens = estimateTokens([prompt ?? '', ...[handoff.message, ...tail.messages].map(textOf)].join('\n'));
    try {
      this.#host.rotated?.({ tokens, reordered: moved.length > 0 });
    } catch (error) {
      this.#log(`[window] showing the new window failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      this.#options.checkpoints.windowStarted(store.id, next.startSeq);
    } catch (error) {
      this.#log(`[window] telling the checkpoints failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  #readJournal(date: string): string {
    try {
      return this.#options.journal.read(date);
    } catch (error) {
      this.#log(`[window] reading the journal for ${date} failed: ${error instanceof Error ? error.message : error}`);
      return '';
    }
  }

  /** The system prompt as it is now; undefined if it cannot be built now (the window's first turn builds it). */
  #build(): string | undefined {
    try {
      return this.#host.instructions();
    } catch (error) {
      this.#log(`[window] building the system prompt failed: ${error instanceof Error ? error.message : error}`);
      return undefined;
    }
  }

  #load(): WindowState | undefined {
    try {
      const stored = this.#host.store.getJson<unknown>(WINDOW_KEY);
      return validState(stored) ? stored : undefined;
    } catch {
      return undefined;
    }
  }

  #loadPrompt(): string | undefined {
    try {
      return this.#host.store.getMeta(WINDOW_PROMPT_KEY);
    } catch {
      return undefined;
    }
  }

  /** The window's state (not its prompt: that is written only when a window starts). */
  #save() {
    if (this.#stopped) return;
    try {
      this.#host.store.setJson(WINDOW_KEY, this.#state);
    } catch (error) {
      this.#log(`[window] storing the window failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  #savePrompt() {
    if (this.#stopped || this.#prompt === undefined) return;
    try {
      this.#host.store.setMeta(WINDOW_PROMPT_KEY, this.#prompt);
    } catch (error) {
      this.#log(`[window] storing the system prompt failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  #log(line: string) {
    (this.#options.log ?? console.error)(line);
  }
}

/** The `window` dependency of a Conversation: one ConversationWindow per conversation, sharing these options. */
export interface WindowFactory {
  (host: WindowHost): TurnWindow;
  /** Resolves once no window prepares a summary or rotates (the host waits for it when closing). */
  settled(): Promise<void>;
}

export function conversationWindow(options: WindowOptions): WindowFactory {
  const open = new Set<ConversationWindow>();
  const make = (host: WindowHost): TurnWindow => {
    const window: ConversationWindow = new ConversationWindow(host, options, () => open.delete(window));
    open.add(window);
    return window;
  };
  return Object.assign(make, {
    settled: async () => {
      await Promise.allSettled([...open].map(window => window.settled()));
    },
  });
}
