// What the page shows of the conversation's turn: the host's chat.turn snapshot, read in one place. An unknown turn
// (no snapshot yet, or the socket closed) shows nothing and takes no message.
import type { TurnPending, TurnState } from '@mose/protocol';
import { type StepItem, stepStatus } from './stream.ts';

/** The agent is on the turn: anything but idle. */
export const isLive = (turn: TurnState | undefined) => turn !== undefined && turn.phase !== 'idle';

/** The caption under the agent's name: the host's words for what it is doing (Thinking…, Opening the page…). */
export const turnCaption = (turn: TurnState | undefined): string | undefined => turn?.activity?.text || undefined;

/** The reply still streaming: the last unfinished agent message, while the turn is answering. */
export function streamingId(
  turn: TurnState | undefined,
  items: readonly { id: string; kind: string; done?: boolean }[],
): string | undefined {
  if (turn?.phase !== 'answering') return;
  return items.findLast(item => item.kind === 'agent' && !item.done)?.id;
}

/** The phases in which the agent is busy on its turn: preparing, thinking, running steps or writing. */
const busyPhases: ReadonlySet<string> = new Set(['preparing', 'thinking', 'working', 'answering']);
/**
 * The item kinds the dots follow; a newer host's other kinds are skipped. A scheduled run's header counts like the
 * user's message: the dots show under it while the run's turn is busy, and so does an answered request card. A
 * reminder is not part of any turn (the host posts it whenever it is due), so it does not decide them.
 */
const shownKinds: ReadonlySet<string> = new Set(['user', 'agent', 'notice', 'tool', 'run', 'request']);

/**
 * The typing dots: a small agent bubble at the bottom of the conversation while the agent is busy and has nothing of
 * its own streaming there. Busy: preparing, thinking, working or answering, with nothing waiting on the user (a
 * request card or the browser: `turn.pending`). Not after the turn's answer, nor while a reply streams in its own
 * bubble (the dots become that bubble). After anything else (the user's message, steps, a notice, a commentary, an
 * answered card) the dots show again. A reply with no words yet counts as the dots. No turn (none yet, or the link
 * dropped), idle and stopping: no dots.
 */
export function typingShown(
  turn: TurnState | undefined,
  items: readonly { kind: string; text?: string; done?: boolean; phase?: string | undefined }[],
): boolean {
  if (!turn || turn.pending || !busyPhases.has(turn.phase)) return false;
  const last = items.findLast(item => shownKinds.has(item.kind));
  if (last?.kind !== 'agent' || !last.text) return true;
  if (!last.done) return false;
  return last.phase === 'commentary';
}

/** The browser waiting for the user (sign-in, CAPTCHA…); it may outlast the turn. */
export const browserWait = (turn: TurnState | undefined): TurnPending | undefined =>
  turn?.pending?.kind === 'browser' ? turn.pending : undefined;

/**
 * Whether a run of browser steps is the turn's live one: the newest run, while the browser waits for the user, or while
 * the turn goes on and one of its steps runs or the agent holds the browser. Between two steps none runs while the
 * model picks the next one, so `agentHolds` keeps the run live through that gap. A stopped step is not live.
 */
export function liveSteps(
  turn: TurnState | undefined,
  steps: readonly StepItem[],
  newest: boolean,
  agentHolds: boolean,
) {
  if (!newest) return false;
  if (browserWait(turn)) return true;
  if (!isLive(turn)) return false;
  if (steps.some(step => stepStatus(step) === 'running')) return true;
  return agentHolds && steps.at(-1)?.presentation?.status !== 'cancelled';
}

/** The composer: whether it takes a message, and whether Stop shows beside Send. Both come from the turn. */
export function composerGate(turn: TurnState | undefined) {
  return { ready: turn?.input === 'send', stop: Boolean(turn?.canInterrupt) };
}
