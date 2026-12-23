// A turn's writes to the transcript, each one change (split out of conversation.ts): its inputs, each finished step,
// its end, and the messages moved on to the next turn.
import type { ServerMessage } from '@mose/protocol';
import type { ModelMessage, UserModelMessage } from 'ai';
import { NOT_SAVED } from './conversation-deps.ts';
import type { TurnOrigin } from './host-turn.ts';
import type { ConversationStore } from './transcript.ts';
import type { TurnResult } from './turn-runner.ts';

/** A user message on its way to the model. */
export interface Input {
  id: string;
  message: UserModelMessage;
  /** The host turn it starts (kept with it while it waits, pending_inputs.origin); absent for the user's inputs. */
  origin?: TurnOrigin;
}

/** Inputs join the history and stop being pending; `begin`: the turn starts with them. */
export function storeInputs(store: ConversationStore, turnId: string, inputs: readonly Input[], begin = false): void {
  store.transaction(() => {
    if (begin) store.beginTurn(turnId);
    store.appendMessages(
      turnId,
      inputs.map(input => input.message),
    );
    for (const input of inputs) store.removePending(input.id);
  });
}

/** A finished step's messages, with the steered messages it delivered (no longer pending), stored as one change. */
export function storeStep(store: ConversationStore, turnId: string, messages: ModelMessage[]): void {
  const pending = store.pending().filter(input => input.turnId === turnId);
  store.transaction(() => {
    store.appendMessages(turnId, messages);
    for (const message of messages) {
      if (message.role !== 'user') continue;
      const json = JSON.stringify(message);
      const match = pending.find(input => JSON.stringify(input.message) === json);
      if (match) {
        store.removePending(match.id);
        pending.splice(pending.indexOf(match), 1);
      }
    }
  });
}

/** What waits after the turn: steered in but not stored with a step, or waiting for the next turn, in order. */
export const leftoverInputs = (store: ConversationStore, turnId: string): Input[] =>
  store
    .pending()
    .filter(input => input.turnId === turnId)
    .map(({ id, message }) => ({ id, message }));

/** The turn's end (a failed one shows a notice), with the inputs that never ran: the model still reads them later. */
export function storeEnd(
  store: ConversationStore,
  emit: (message: ServerMessage) => void,
  turnId: string,
  result: TurnResult,
  unrun: readonly Input[],
): void {
  store.transaction(() => {
    store.endTurn(turnId, result.outcome, result.detail);
    if (result.outcome === 'failed')
      store.upsertItem({
        id: `${turnId}-failed`,
        kind: 'notice',
        text: result.detail ?? 'The task failed.',
        at: new Date().toISOString(),
      });
    store.appendMessages(
      turnId,
      unrun.map(input => input.message),
    );
    for (const input of unrun) store.removePending(input.id);
  });
  if (result.outcome === 'failed') {
    const notice = store.item(`${turnId}-failed`);
    if (notice) emit({ t: 'chat.item', item: notice });
  }
}

/**
 * The turn's end stored, with what waits after it (`leftovers`) and whether the next turn starts with it (a message
 * sent after Stop, or steered in too late for a completed turn). A store write that fails (disk full, closed database)
 * still ends the turn, as failed: the host stays up and a message sent after Stop still runs.
 */
export function closeTurn(
  store: ConversationStore,
  emit: (message: ServerMessage) => void,
  turnId: string,
  result: TurnResult,
  continueAfter: boolean,
): { ended: TurnResult; leftovers: Input[]; startNext: boolean } {
  let leftovers: Input[] = [];
  try {
    leftovers = leftoverInputs(store, turnId);
  } catch (error) {
    console.error('[chat] reading what waits for the next turn failed:', error);
  }
  const startNext = leftovers.length > 0 && (continueAfter || result.outcome === 'completed');
  try {
    storeEnd(store, emit, turnId, result, startNext ? [] : leftovers);
    return { ended: result, leftovers, startNext };
  } catch (error) {
    console.error('[chat] ending the turn failed:', error);
    try {
      store.endTurn(turnId, 'failed', NOT_SAVED);
    } catch {
      // Still 'running' in the file: the next start closes it as cut off.
    }
    return { ended: { outcome: 'failed', detail: NOT_SAVED }, leftovers, startNext };
  }
}

/** The messages that start the next turn show in it. */
export function moveItems(
  store: ConversationStore,
  emit: (message: ServerMessage) => void,
  inputs: readonly Input[],
  turnId: string,
): void {
  for (const input of inputs)
    try {
      const item = store.item(input.id);
      if (item?.kind !== 'user') continue;
      const moved = { ...item, turnId };
      store.upsertItem(moved);
      emit({ t: 'chat.item', item: moved });
    } catch (error) {
      console.error('[chat] moving a message to the next turn failed:', error);
    }
}
