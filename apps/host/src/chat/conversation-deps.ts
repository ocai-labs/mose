// What a Conversation is given (its store, its model and tools, and the hooks the host wires to it), and the small
// helpers it shares with its split-out parts (host-run.ts).
import type { ActivityStep, ChatItem, ServerMessage, TurnOutcome } from '@mose/protocol';
import type { LanguageModel, ToolSet } from 'ai';
import type { TokenUse, UsageSource } from '../model/usage.ts';
import type { Redactor } from '../shared/redact.ts';
import type { TokenSize } from '../shared/tokens.ts';
import type { HostTool } from '../tools/host-tool.ts';
import type { TurnOrigin } from './host-turn.ts';
import type { MediaFiles } from './media.ts';
import type { ConversationStore } from './transcript.ts';
import type { runTurn } from './turn-runner.ts';
import type { TurnWindow, WindowHost } from './window.ts';

export interface ConversationDeps {
  store: ConversationStore;
  emit(message: ServerMessage): void;
  redactor: Redactor;
  /** The model now; undefined blocks Send (`noModel`). */
  /** tools: the ones the service runs itself (ModelChoice.tools); service: its service's id (Settings → Usage). */
  model(): { id: string; model: LanguageModel; tools?: ToolSet; service?: string } | undefined;
  /** The model the turns the host starts run on (a scheduled run, the review) while nobody wrote into them; undefined:
   * model(). Settings → Model → Background model. */
  backgroundModel?(): { id: string; model: LanguageModel; tools?: ToolSet; service?: string } | undefined;
  instructions(): string;
  /** The tools a turn may use. */
  tools(): HostTool[];
  /** Read at the start of each turn. */
  contextBudget: TokenSize;
  /** /work, where the images and PDFs user messages point at are read from (media.ts); without it none are taken. */
  media?: MediaFiles;
  /** Recovery found a turn cut off by a restart: the next turn tells the model. */
  restarted?: boolean;
  /**
   * A turn may start now (true), or `start` is called once a slot frees (it returns whether it took the slot); the
   * function returned instead of true takes the turn out of the line.
   */
  slot?(start: () => boolean): true | (() => void);
  /** A turn that had a slot ended. */
  slotFreed?(): void;
  /** A turn waits for a slot: no turn of this conversation runs, so a browser kept for it is free for others. */
  queued?(): void;
  /** The browser's wait in this conversation changed. */
  waitChanged?(): void;
  /** The browser waits for the user in this conversation (its tools are taken away meanwhile). */
  browserWaiting?(): boolean;
  /** A user reply hands a browser waiting in this conversation back (unless the user holds it). */
  userReply?(): Promise<unknown>;
  /** The turn ended: the browser lease is free. */
  releaseBrowser?(turnId: string): void;
  /** The turn used the browser: its memory notes become untrusted. */
  browserUsed?(turnId: string): void;
  /**
   * The turn's end is stored: called first, before the window may start a summary (the checkpoints count the turn
   * here, so the summary's count includes it). Not called once the conversation is closed. `dropped`: a host turn
   * keep() dropped (its messages and items are gone: nothing to count or journal).
   */
  turnEnding?(turnId: string, info: { dropped: boolean }): void;
  /** The turn ended and what it held is freed (after turnEnding and the window); called also once closed. */
  turnEnded?(turnId: string, info: TurnEndInfo): void;
  /** How the turn ended, once pages see it (a failed one marks a topic unread). Not called for a dropped turn. */
  outcome?(outcome: TurnOutcome): void;
  /** A user or agent message is final (memory search indexes it); a host turn's agent messages once it is kept. */
  messageDone?(item: ChatItem & { kind: 'user' | 'agent' }): void;
  /** The host posted an item (a reminder): it landed, like an agent message (a topic turns unread). */
  posted?(item: ChatItem): void;
  /** The clock for userActive (default Date.now). */
  now?(): number;
  /** A model call of the turn finished, with its tokens and the model it ran on (Settings → Usage). */
  modelUsed?(turnId: string, usage: TokenUse, source: UsageSource): void;
  /** The model's context window in tokens: each step's input tokens against it is the context use (read at each step,
   * so it follows the model). */
  contextWindow?: TokenSize;
  /**
   * The conversation's context window (window.ts `conversationWindow`), made once with the conversation's store;
   * without it every turn sends the whole history and `instructions()` as they are now.
   */
  window?(host: WindowHost): TurnWindow;
  /** The bug-report trace of this conversation's model calls (trace.ts). */
  trace?(kind: 'request' | 'model', frame: unknown): void;
  /** Injected for tests. */
  run?: typeof runTurn;
  maxSteps?: number;
}

/** How a turn ended, for turnEnded (what the feed and Activity record). */
export interface TurnEndInfo {
  /** A host turn keep() dropped: its messages and items are gone. */
  dropped: boolean;
  /** Whose turn it was at its end: a host turn the user wrote into is theirs. */
  startedBy: 'user' | 'host';
  /** What started a host turn; absent for the user's turns (a host turn the user wrote into included). */
  origin?: TurnOrigin;
  /** A hand-back's continuation of a host turn nobody wrote into: it carries that turn's origin, but the scheduler
   * or the review already finished with that turn, so nothing else records this one. */
  continued?: true;
  outcome: TurnOutcome;
  detail?: string;
  /** The final answer (the last agent message, unless it is commentary); '' when there is none. A dropped turn has
   * its answer too (read before it was deleted). */
  answer: string;
  /** The turn's first user text, on one line and clipped to TURN_TITLE_MAX; '' when the user wrote nothing in it. */
  title: string;
  /** That first user text whole (Activity's detail); absent when the user wrote nothing in the turn. */
  request?: string;
  /** The turn's tool steps in order, as the chat last showed them (a dropped turn's too); absent when it took none. */
  steps?: ActivityStep[];
}

/** The longest TurnEndInfo.title. */
export const TURN_TITLE_MAX = 80;

/** One line, trimmed, at most TURN_TITLE_MAX (an ellipsis ends a clipped one). */
export function turnTitle(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > TURN_TITLE_MAX ? `${line.slice(0, TURN_TITLE_MAX - 1).trimEnd()}…` : line;
}

export class InputError extends Error {}

/** Runs a hook; its failure is logged, and what follows it still runs. */
export function guarded(what: string, run: () => unknown): void {
  try {
    run();
  } catch (error) {
    console.error(`[chat] ${what} failed:`, error);
  }
}

export const NOT_SAVED = 'The task could not be saved.';

/** The user wrote here this recently: they are talking here (a scheduled run waits). */
export const USER_ACTIVE_MS = 2 * 60_000;
