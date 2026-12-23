// One conversation as the page holds it, and how each chat.* message changes it. Pure: conversations.ts routes each
// event to its conversation's state by `conversation`, and this reduces it there.
import type { ChatItem, ContextUse, ServerMessage, TurnState } from '@mose/protocol';

export interface ChatState {
  items: ChatItem[];
  /** The host has items older than items[0], paged in by conversation.older as the reader scrolls up. */
  more: boolean;
  loadingOlder: boolean;
  /** The turn as the host last reported it; undefined until chat.reset after (re)connecting. */
  turn: TurnState | undefined;
  /** chat.reset has arrived on this socket. */
  loaded: boolean;
  /** How full the conversation's context was at its latest model step (chat.reset, chat.context). */
  context: ContextUse | undefined;
}

export const EMPTY_CHAT: ChatState = {
  items: [],
  more: false,
  loadingOlder: false,
  turn: undefined,
  loaded: false,
  context: undefined,
};

/** At most this many items are held; older ones are dropped and paged in again on scroll-up. */
export const MAX_ITEMS = 1000;

/** A turn snapshot replaces the one held whole, unless it is older (a lower seq): stale snapshots are dropped. */
export function newerTurn(held: TurnState | undefined, next: TurnState): TurnState {
  return held && next.seq < held.seq ? held : next;
}

export function chatReducer(chat: ChatState, message: ServerMessage): ChatState {
  switch (message.t) {
    case 'chat.reset': {
      // Older pages the reader already scrolled in stay above the reset's first item.
      const first = message.items[0];
      const at = first ? chat.items.findIndex(item => item.id === first.id) : -1;
      const kept = at > 0 ? chat.items.slice(0, at) : [];
      const items = [...kept, ...message.items];
      return {
        items: items.slice(-MAX_ITEMS),
        more: items.length > MAX_ITEMS || (kept.length ? chat.more : message.more),
        loadingOlder: false,
        turn: newerTurn(chat.turn, message.turn),
        loaded: true,
        context: message.context,
      };
    }
    case 'chat.item': {
      const index = chat.items.findIndex(item => item.id === message.item.id);
      const items = index >= 0 ? chat.items.with(index, message.item) : [...chat.items, message.item];
      return {
        ...chat,
        items: items.slice(-MAX_ITEMS),
        more: chat.more || items.length > MAX_ITEMS,
      };
    }
    case 'chat.delta': {
      const index = chat.items.findIndex(item => item.id === message.id);
      const item = chat.items[index];
      if (item?.kind !== 'agent') return chat;
      return { ...chat, items: chat.items.with(index, { ...item, text: item.text + message.delta }) };
    }
    case 'chat.turn': {
      const { t: _t, conversation: _conversation, ...turn } = message;
      const next = newerTurn(chat.turn, turn);
      return next === chat.turn ? chat : { ...chat, turn: next };
    }
    case 'chat.context':
      return { ...chat, context: message.context };
    default:
      return chat;
  }
}

/** The socket closed: what the agent is doing is unknown until the host replays it (the items stay shown). */
export const chatDisconnected = (chat: ChatState): ChatState => ({
  ...chat,
  turn: undefined,
  loadingOlder: false,
  loaded: false,
});

/** The older page before `before`, put above it; nothing changes if the oldest item moved meanwhile (a reset). */
export function olderArrived(
  chat: ChatState,
  before: string,
  answer: Extract<ServerMessage, { t: 'chat.older' }> | undefined,
): ChatState {
  if (!answer || chat.items[0]?.id !== before) return { ...chat, loadingOlder: false };
  const shown = new Set(chat.items.map(item => item.id));
  return {
    ...chat,
    items: [...answer.items.filter(item => !shown.has(item.id)), ...chat.items],
    more: answer.more,
    loadingOlder: false,
  };
}
