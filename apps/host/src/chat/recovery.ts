// A restart's clean-up for one conversation, run once at startup (Conversations) before its Conversation exists:
// - a turn cut off by the restart ends as failed with a host notice, its open items are closed (a request card that
//   still waited expires: nothing waits for its answer any more), and the messages
//   steered into it that the model never received join its history in order;
// - a turn that was waiting for a slot (its inputs are pending under a turn id that never began) is not touched: it is
//   handed back so the Conversation queues it again, as it was;
// - unless it is a host turn nobody wrote into (every input has an origin): nothing would take its result or decide to
//   keep it (its caller's promise died with the process), so it is dropped: its inputs go, and so does the header it
//   showed when it was accepted (it never ran). Its owner (the scheduler) finds its run unfinished and settles it; a
//   run whose header is still there (ConversationStore.hasItem) really began. A host turn the user wrote into is
//   theirs: it is queued again as a user turn. Host notes are taken only when a turn starts, so none are lost.
import type { ChatItem } from '@mose/protocol';
import type { TurnOrigin } from './host-turn.ts';
import type { ConversationStore, PendingInput } from './transcript.ts';

export const RESTARTED_DETAIL = 'The host restarted while this task was running.';

export interface Recovered {
  /** A running turn was cut off (the next turn tells the model). */
  restarted: boolean;
  /** A turn that waited for a slot, with its inputs in order: the Conversation begins it again. */
  queued?: { turnId: string; inputs: PendingInput[] };
  /** The origin of a waiting host turn that was dropped. */
  droppedHost?: TurnOrigin;
}

/** An item the cut-off turn left open, closed: a step cancelled, a card expired, text done. */
function closed(item: Extract<ChatItem, { kind: 'agent' | 'tool' | 'request' }>): ChatItem {
  if (item.kind === 'tool')
    return { ...item, done: true, success: false, presentation: { ...item.presentation, status: 'cancelled' } };
  if (item.kind === 'request') return { ...item, status: 'expired' };
  return { ...item, done: true };
}

export function recoverConversation(store: ConversationStore, at = new Date()): Recovered {
  const running = store.runningTurns();
  const pending = store.pending();
  if (!running.length && !pending.length) return { restarted: false };
  const waiting = pending.filter(input => !store.hasTurn(input.turnId));
  const steered = pending.filter(input => !waiting.includes(input));
  const hostOnly = waiting.length > 0 && waiting.every(input => input.origin);
  const queued = hostOnly ? [] : waiting;
  store.transaction(() => {
    if (hostOnly) for (const input of waiting) store.removePending(input.id);
    for (const item of store.openItems()) store.upsertItem(closed(item));
    for (const input of steered) {
      store.appendMessages(input.turnId, [input.message]);
      store.removePending(input.id);
    }
    for (const id of running) {
      store.endTurn(id, 'failed', RESTARTED_DETAIL, at);
      store.upsertItem({
        id: `${id}-restart`,
        kind: 'notice',
        text: 'The host restarted while working on this, so the task stopped. Send a message to continue.',
        at: at.toISOString(),
      });
    }
  });
  // The header of the dropped host turn (stamped with its id; it has nothing else): its own transaction.
  if (hostOnly) for (const turnId of new Set(waiting.map(input => input.turnId))) store.deleteTurn(turnId);
  return {
    restarted: running.length > 0,
    ...(queued.length ? { queued: { turnId: queued[0]!.turnId, inputs: queued } } : {}),
    ...(hostOnly && waiting[0]!.origin ? { droppedHost: waiting[0]!.origin } : {}),
  };
}
