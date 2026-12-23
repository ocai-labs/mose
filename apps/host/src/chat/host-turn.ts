// A turn the host starts itself (a scheduled task's run, the morning review, a hand-back): what it asks for and what it gets
// back. Types only; the entry that runs it comes with its first user.
import type { ChatItem, TurnOutcome } from '@mose/protocol';

/** Who started a host turn; tools see it on TurnScope.origin (undefined for the user's turns). */
export type TurnOrigin =
  | { kind: 'schedule'; scheduleId: string; runId: string }
  | { kind: 'review' }
  | { kind: 'handback' };

export interface HostTurnRequest {
  /** The turn's input, which the user does not see. */
  text: string;
  /** Facts for the model that ride on the input (turn-input.ts). */
  context?: string;
  origin: TurnOrigin;
  /** An item shown at the top of the turn (a scheduled run's header). */
  header?: ChatItem;
  /** At the end, before window/checkpoint hooks: false drops the turn's messages and items (never when the user wrote into it). */
  keep?(result: HostTurnResult): boolean;
}

export interface HostTurnResult {
  turnId: string;
  outcome: TurnOutcome;
  detail?: string;
  /** The turn's final answer (its last agent message); '' when there is none. */
  answer: string;
  /** The user wrote into the turn: it is theirs too, and is never dropped. */
  userJoined: boolean;
  /** keep() said false and the turn's messages and items were deleted. */
  dropped: boolean;
  /** A hand-back's continuation of a host turn nobody wrote into (it carries that turn's origin and keep). */
  continued?: true;
}

export type HostTurnStart =
  | { turnId: string; done: Promise<HostTurnResult> }
  | { refused: 'closed' | 'noModel' | 'busy' };
