// The signed-in page's state, and how each host message changes it (the answers to requests go to whoever asked).
// What a conversation holds lives with its reducer (chat-slice.ts); the routing between them in conversations.ts.
import {
  type ActivityEntry,
  type AgentNotice,
  type BrowserDialog,
  type HeartbeatView,
  type Identity,
  MAIN,
  type ModelState,
  type ReviewState,
  type ScheduleView,
  type ServerMessage,
  type Takeover,
  type Topic,
} from '@mose/protocol';
import type { Holder } from '@/lib/chat/situation.ts';
import {
  type Conversations,
  conversationsDisconnected,
  INITIAL_CONVERSATIONS,
  isChatEvent,
  routeChatEvent,
  topicsArrived,
} from './conversations.ts';
import { type DomainStates, domainsReducer, domainsRelinked, INITIAL_DOMAINS } from './domains.ts';
import type { LinkState } from './transport.ts';

/** The chat's state here; the other domains' slices (the Library, settings, …) come from domains.ts. */
export interface AppState extends DomainStates {
  link: LinkState;
  /** The agent's name, from welcome. */
  agentName: string;
  /** Main and every topic this page has loaded, by conversation id. */
  conversations: Conversations;
  /** Every topic, archived ones included (chat.topics); the list sorts them. */
  topics: readonly Topic[];
  /** What the main area shows: MAIN, a topic's id, or NEW_TOPIC. */
  current: string;
  /** A new topic's first message is on its way (topic.create sent, topic.created not back yet). */
  creatingTopic: boolean;
  /** Topics whose conversation.load the host refused, with its message; opening one again retries. */
  failedLoads: Readonly<Record<string, string>>;
  model: ModelState | undefined;
  /** Every scheduled reminder and task, all conversations, soonest first (schedules); kept as last heard while offline. */
  schedules: readonly ScheduleView[];
  /** Activity across every conversation, newest first (activity); kept as last heard while offline. */
  activity: readonly ActivityEntry[];
  /** The review's state (activity); undefined until the host sends it. */
  review: ReviewState | undefined;
  /** The review as a schedule, with its actions (heartbeat); undefined until the host sends it. */
  heartbeat: HeartbeatView | undefined;
  /** The browser takeovers (takeovers); kept as last heard while offline. */
  takeovers: readonly Takeover[];
  /** The agent's identity for the Identity tab (identity); undefined until the host sends it. */
  identity: Identity | undefined;
  /** Who controls the browser (browser.holder). */
  holder: Holder;
  /** The page on the browser's screen (browser.state): its address ('' when none), title and a JavaScript dialog
   * waiting for an answer; undefined until the host sends it, and while offline. */
  browser: { url: string; title?: string | undefined; dialog?: BrowserDialog | undefined } | undefined;
  /** The failure toast: an action the user just took failed. key restarts it for the same text. */
  failure: { text: string; key: number } | null;
  /** The notices popped up (agent.notify), oldest first, at most MAX_TOASTS; the session closes each after NOTICE_MS. */
  toasts: readonly NoticeToast[];
}

/** A notice as the page pops it up; key tells it apart from another with the same text. */
export interface NoticeToast {
  key: number;
  notice: AgentNotice;
}

/** At most this many notices show at once; a new one pushes out the oldest. */
export const MAX_TOASTS = 3;

export const INITIAL_STATE: AppState = {
  link: 'connecting',
  agentName: 'Mose',
  conversations: INITIAL_CONVERSATIONS,
  topics: [],
  current: MAIN,
  creatingTopic: false,
  failedLoads: {},
  model: undefined,
  schedules: [],
  activity: [],
  review: undefined,
  heartbeat: undefined,
  takeovers: [],
  identity: undefined,
  holder: 'none',
  browser: undefined,
  failure: null,
  toasts: [],
  ...INITIAL_DOMAINS,
};

/** Everything but the answers to requests. */
export function appReducer(state: AppState, message: ServerMessage): AppState {
  if (isChatEvent(message)) {
    const conversations = routeChatEvent(state.conversations, message);
    return conversations === state.conversations ? state : { ...state, conversations };
  }
  switch (message.t) {
    case 'welcome':
      return { ...state, agentName: message.agentName || state.agentName };
    case 'chat.model': {
      const { t: _t, ...model } = message;
      return { ...state, model };
    }
    case 'chat.topics':
      return topicsArrived(state, message.topics);
    case 'browser.holder':
      return { ...state, holder: message.holder };
    case 'browser.state':
      return { ...state, browser: { url: message.url, title: message.title, dialog: message.dialog } };
    case 'schedules':
      return { ...state, schedules: message.schedules };
    case 'heartbeat':
      return { ...state, heartbeat: message.heartbeat };
    case 'activity':
      return { ...state, activity: message.entries, review: message.review };
    case 'takeovers':
      return { ...state, takeovers: message.takeovers };
    // The Identity tab is sent again when the name changes (a rename, an edit of SOUL.md): the page's name follows.
    case 'identity': {
      const { t: _t, ...identity } = message;
      return { ...state, identity, agentName: identity.name || state.agentName };
    }
    // agent.notify is a moment the session decides about (whether to pop it up, a desktop notification): toastAdded.
    default:
      return domainsReducer(state, message);
  }
}

/** A notice pops up, after the ones showing; past MAX_TOASTS the oldest goes. */
export const toastAdded = (state: AppState, toast: NoticeToast): AppState => ({
  ...state,
  toasts: [...state.toasts, toast].slice(-MAX_TOASTS),
});

/** A notice closes (its time ran out, it was dismissed or opened); the same state if it is not showing. */
export function toastDismissed(state: AppState, key: number): AppState {
  if (!state.toasts.some(toast => toast.key === key)) return state;
  return { ...state, toasts: state.toasts.filter(toast => toast.key !== key) };
}

/** The schedules that belong to a conversation (created there, and running and posting there), soonest first. */
export const schedulesIn = (schedules: readonly ScheduleView[], conversation: string): ScheduleView[] =>
  schedules.filter(schedule => schedule.conversation === conversation);

/** The link changed: off it, what the agent is doing is unknown until the host replays it (the items stay shown). */
export function linkChanged(state: AppState, link: LinkState): AppState {
  if (link === 'open') return { ...domainsRelinked(state), link };
  return {
    ...domainsRelinked(state),
    link,
    conversations: conversationsDisconnected(state.conversations),
    holder: 'none',
    browser: undefined,
  };
}
