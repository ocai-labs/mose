// The page's conversations: main plus the topics it has opened, each a ChatState that chat-slice.ts reduces. Chat
// events name their conversation (`conversation`, absent for main); this routes them. Pure, like the reducer.
import { MAIN, type ServerMessage, type Topic, type TurnState } from '@mose/protocol';
import { type ChatState, chatDisconnected, chatReducer, EMPTY_CHAT } from './chat-slice.ts';

/** What the main area shows when it is not a conversation yet: the + in the list's empty topic, sent as topic.create. */
export const NEW_TOPIC = ':new-topic';

export type Conversations = Readonly<Record<string, ChatState>>;

/** Main is always there, before its chat.reset. */
export const INITIAL_CONVERSATIONS: Conversations = { [MAIN]: EMPTY_CHAT };

type ChatEvent = Extract<
  ServerMessage,
  { t: 'chat.reset' | 'chat.item' | 'chat.delta' | 'chat.turn' | 'chat.context' }
>;
const CHAT_EVENTS: ReadonlySet<string> = new Set([
  'chat.reset',
  'chat.item',
  'chat.delta',
  'chat.turn',
  'chat.context',
]);

export const isChatEvent = (message: ServerMessage): message is ChatEvent => CHAT_EVENTS.has(message.t);

/** The conversation id a chat event belongs to. */
export const conversationOf = (message: { conversation?: string | undefined }): string => message.conversation ?? MAIN;

/**
 * The event reduced into its conversation's state. A topic the page has not loaded starts at its chat.reset; anything
 * else for it before then is dropped (the reset carries it), so topics nobody opened hold nothing.
 */
export function routeChatEvent(conversations: Conversations, message: ChatEvent): Conversations {
  const id = conversationOf(message);
  const held = conversations[id];
  if (!held && message.t !== 'chat.reset') return conversations;
  const next = chatReducer(held ?? EMPTY_CHAT, message);
  return next === held ? conversations : { ...conversations, [id]: next };
}

/** The socket closed: every conversation's turn is unknown until it is loaded again. */
export const conversationsDisconnected = (conversations: Conversations): Conversations =>
  Object.fromEntries(Object.entries(conversations).map(([id, chat]) => [id, chatDisconnected(chat)]));

/** One conversation's state changed by `update`; a conversation the page does not hold is left alone. */
export function updateConversation(
  conversations: Conversations,
  id: string,
  update: (chat: ChatState) => ChatState,
): Conversations {
  const held = conversations[id];
  return held ? { ...conversations, [id]: update(held) } : conversations;
}

const idleTurns = new WeakMap<TurnState, ChatState>();
const NO_TURN_CHAT: ChatState = { ...EMPTY_CHAT, loaded: true };

/**
 * The empty topic's chat: nothing in it, and an idle turn that takes a message when main's does (a model is set up, the
 * link is open). Kept per main turn, so a selector gets the same object until main's turn changes.
 */
export function newTopicChat(mainTurn: TurnState | undefined): ChatState {
  if (!mainTurn) return NO_TURN_CHAT;
  let chat = idleTurns.get(mainTurn);
  if (!chat) {
    const turn: TurnState = {
      seq: 0,
      phase: 'idle',
      canInterrupt: false,
      input: mainTurn.input,
      ...(mainTurn.blocked ? { blocked: mainTurn.blocked } : {}),
    };
    chat = { ...EMPTY_CHAT, turn, loaded: true };
    idleTurns.set(mainTurn, chat);
  }
  return chat;
}

/** The state of the conversation `id` shows, for selectors: main, a topic, or the empty topic. */
export function chatOf(conversations: Conversations, id: string): ChatState {
  if (id === NEW_TOPIC) return newTopicChat(conversations[MAIN]?.turn);
  return conversations[id] ?? EMPTY_CHAT;
}

/**
 * A new topic list (chat.topics). A topic that was in the list and is gone (deleted, here or elsewhere) loses its
 * state, and if it was open the page goes back to main. One the page just created may not be in an older list yet, so
 * only a topic that disappears counts.
 */
export function topicsArrived<S extends { topics: readonly Topic[]; conversations: Conversations; current: string }>(
  state: S,
  topics: readonly Topic[],
): S {
  const present = new Set(topics.map(topic => topic.id));
  const gone = state.topics.filter(topic => !present.has(topic.id)).map(topic => topic.id);
  let { conversations, current } = state;
  if (gone.length) {
    conversations = Object.fromEntries(Object.entries(conversations).filter(([id]) => !gone.includes(id)));
    if (gone.includes(current)) current = MAIN;
  }
  return { ...state, topics, conversations, current };
}
