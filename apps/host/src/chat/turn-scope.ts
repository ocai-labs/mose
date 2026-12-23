// A conversation's running turn (Running, as Conversation keeps it) and what a tool call knows about it (TurnScope).
// Who started it, its origin and the user's texts are read live: once the user writes into a host turn, it is theirs.
// Also how a turn ended (TurnEndInfo), for the conversation's turnEnded hook.
import type { Experimental_Steering as Steering } from 'ai';
import type { Redactor } from '../shared/redact.ts';
import type { StepCards, TurnScope } from '../tools/host-tool.ts';
import { type TurnEndInfo, turnTitle } from './conversation-deps.ts';
import { type HostRun, originOf, startedByOf, turnAnswer } from './host-run.ts';
import type { TurnOrigin } from './host-turn.ts';
import type { ConversationStore } from './transcript.ts';
import type { TurnItems } from './turn-items.ts';
import { createSteering, type TurnResult } from './turn-runner.ts';
import type { Input } from './turn-store.ts';

/** The parts of a running turn a scope reads (the conversation's Running has them). */
export interface ScopedTurn {
  readonly id: string;
  /** Read each time: a host turn becomes the user's when they write into it. */
  readonly startedBy: 'user' | 'host';
  /** What started a host turn; undefined for the user's turns (and once the user wrote into it). */
  readonly origin: TurnOrigin | undefined;
  /** What started a host turn, also after the user wrote into it; undefined for the user's turns. */
  readonly startedAs: TurnOrigin | undefined;
  /** The inputs the turn started with and those steered into it, in order (user items share their ids). */
  readonly inputIds: readonly string[];
  readonly abort: AbortController;
  readonly userAbort: AbortController;
  readonly undelivered: readonly unknown[];
  browserUsed: boolean;
}

/** The turn running in a conversation. */
export interface Running extends ScopedTurn {
  /** A turn the host started (also once the user wrote into it). */
  host: HostRun | undefined;
  inputIds: string[];
  items: TurnItems;
  /** Ids of the agent messages said in the turn, in order (its answer is the last, unless commentary). */
  said: string[];
  steering: Steering;
  /** Replaced each time the user writes; a browser call ends when its signal aborts. */
  userAbort: AbortController;
  /** Messages steered in that the model has not received, in order. */
  undelivered: Input[];
  /** After the end: start the next turn with what waits (Stop-and-send, or a message sent while stopping). */
  continueAfter: boolean;
  done: Promise<void>;
}

/** A new running turn; `finish` resolves its `done`. */
export function runningTurn(o: {
  id: string;
  host: HostRun | undefined;
  inputIds: string[];
  items: TurnItems;
  said: string[];
}): {
  running: Running;
  finish(): void;
} {
  const { host } = o;
  let finish!: () => void;
  const running: Running = {
    id: o.id,
    // Read live: once the user writes into a host turn, its tools see a user turn (their words, no origin).
    get startedBy() {
      return startedByOf(host);
    },
    get origin() {
      return originOf(host);
    },
    startedAs: host?.origin,
    host,
    inputIds: o.inputIds,
    items: o.items,
    said: o.said,
    abort: new AbortController(),
    steering: createSteering(),
    userAbort: new AbortController(),
    undelivered: [],
    browserUsed: false,
    continueAfter: false,
    done: new Promise<void>(resolve => {
      finish = resolve;
    }),
  };
  return { running, finish };
}

export interface ScopeDeps {
  conversation: string;
  store: ConversationStore;
  cards: StepCards;
  redactor: Redactor;
  /** Still the conversation's running turn. */
  current(): boolean;
  /** The turn used the browser for the first time. */
  browserUsed(turnId: string): void;
}

export function turnScope(turn: ScopedTurn, deps: ScopeDeps): TurnScope {
  const scope: Omit<TurnScope, 'origin' | 'startedAs'> = {
    conversation: deps.conversation,
    turnId: turn.id,
    get startedBy() {
      return turn.startedBy;
    },
    // What the user typed, as shown: inputs without a user item (a hand-back) and messages moved on to the next turn
    // are left out.
    userTexts: () => {
      if (turn.startedBy === 'host') return [];
      return turn.inputIds.flatMap(id => {
        const item = deps.store.item(id);
        return item?.kind === 'user' && item.turnId === turn.id ? [item.text] : [];
      });
    },
    signal: turn.abort.signal,
    userSignal: () => turn.userAbort.signal,
    heldByUserMessage: () => turn.undelivered.length > 0,
    current: deps.current,
    markBrowserUsed: () => {
      if (turn.browserUsed) return;
      turn.browserUsed = true;
      try {
        deps.store.markBrowserUsed(turn.id);
      } catch (error) {
        console.error('[chat] recording that the turn used the browser failed:', error);
      }
      deps.browserUsed(turn.id);
    },
    get browserUsed() {
      return turn.browserUsed;
    },
    cards: deps.cards,
    redactor: deps.redactor,
  };
  // A getter (absent while undefined would need a fixed shape): it follows the turn as the user joins it.
  return Object.defineProperties(scope, {
    origin: { get: () => turn.origin, enumerable: true },
    startedAs: { get: () => turn.startedAs, enumerable: true },
  }) as TurnScope;
}

/**
 * How the turn ended, for turnEnded (after its end is stored and a host turn is settled): a host turn's answer is the
 * one its result read (before a drop deleted it); the title is the first user message that stayed in the turn (one
 * moved on to the next turn does not count), and the request that message whole. A read that fails leaves the answer
 * or title '' (and no request). The steps are the turn's step cards as it last put them.
 */
export function turnEndInfo(
  running: Running,
  store: ConversationStore,
  { outcome, detail, dropped }: TurnResult & { dropped: boolean },
): TurnEndInfo {
  const { host } = running;
  let answer = host?.result?.answer ?? '';
  let title = '';
  let request: string | undefined;
  try {
    if (!host?.result) answer = turnAnswer(store, running.said);
    const first = running.inputIds
      .map(id => store.item(id))
      .find(item => item?.kind === 'user' && item.turnId === running.id);
    if (first?.kind === 'user') {
      title = turnTitle(first.text);
      if (first.text.trim()) request = first.text;
    }
  } catch (error) {
    console.error('[chat] reading how the turn ended failed:', error);
  }
  const steps = running.items.steps().map(({ kind: _kind, turnId: _turnId, ...step }) => step);
  const origin = originOf(host);
  return {
    dropped,
    startedBy: startedByOf(host),
    ...(origin ? { origin } : {}),
    ...(host?.continued ? { continued: true as const } : {}),
    outcome,
    ...(detail ? { detail } : {}),
    answer,
    title,
    ...(request === undefined ? {} : { request }),
    ...(steps.length ? { steps } : {}),
  };
}
