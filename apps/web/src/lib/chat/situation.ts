// The page's situation: what the status line under the agent's name says, which bar shows above the composer, and
// what is disabled. One pure function, so the priority order lives in one place; nothing here is stored.
import type { TurnState } from '@mose/protocol';

/** The page's link to its host. unreachable: the host did not answer the last check (it keeps retrying). */
export type Link = 'open' | 'connecting' | 'unreachable';
export type Holder = 'agent' | 'user' | 'none';

export interface SituationInput {
  link: Link;
  /** The conversation's turn; undefined when there is none (not yet, or offline). */
  turn: Pick<TurnState, 'input' | 'blocked' | 'pending'> | undefined;
  /** Who controls the browser (browser.holder). */
  holder: Holder;
}

/** Status line kinds, first match wins: unreachable (red), connecting (gray). None: the line shows the turn's caption. */
export type StatusKind = 'unreachable' | 'connecting';
export const STATUS_TONE: Record<StatusKind, 'gray' | 'red'> = { unreachable: 'red', connecting: 'gray' };

/**
 * Composer bar kinds, first match wins: the user holds the browser (hand it back), the browser waits for the user
 * (take it over), no model is set up. A refused attachment is the composer's own.
 */
export type BarKind = 'browserHeld' | 'browserWait' | 'noModel';

export interface Situation {
  status: StatusKind | null;
  bar: BarKind | null;
  /** send: the composer takes no message. actions: nothing that needs the host can be done (offline). */
  blocked: { send: boolean; actions: boolean };
}

export function situation({ link, turn, holder }: SituationInput): Situation {
  let status: StatusKind | null = null;
  if (link === 'unreachable') status = 'unreachable';
  else if (link === 'connecting') status = 'connecting';

  // A bar only when the status line has nothing to say: with no link there is nothing to act on.
  let bar: BarKind | null = null;
  if (status === null) {
    const pending = turn?.pending?.kind === 'browser' ? turn.pending : undefined;
    if (holder === 'user' || pending?.holder === 'user') bar = 'browserHeld';
    else if (pending) bar = 'browserWait';
    else if (turn?.blocked === 'noModel') bar = 'noModel';
  }

  return {
    status,
    bar,
    blocked: { send: status !== null || turn === undefined || turn.input === 'none', actions: link !== 'open' },
  };
}
