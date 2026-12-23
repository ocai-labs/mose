// The host↔page WebSocket (/ws): JSON objects tagged by `t`. Parsing checks shape only; content checks
// (sizes, data URLs, redaction) stay with the host code that owns them.
//
// Request/response: a client message that wants an answer carries `requestId`; the host's answer echoes it.
// Chat events carry `conversation` for a topic; without it they belong to the main chat (see MAIN, isMain).
// The page domains (library.ts, system-files.ts, search.ts, settings.ts, services.ts, requests.ts, goals.ts, ideas.ts,
// and feed.ts for Activity's detail) list their own messages, joined into the two unions here.
import { z } from 'zod';
import {
  ChatFileSchema,
  ChatImageSchema,
  MAX_FILES,
  RunStatusSchema,
  TopicStatusSchema,
  WireChatItemSchema,
} from './chat.ts';
import { chatgptClientMessages, chatgptServerMessages } from './chatgpt.ts';
import {
  ActivityEntrySchema,
  AgentNoticeSchema,
  feedClientMessages,
  feedServerMessages,
  IdentitySchema,
  ReviewStateSchema,
  TakeoverSchema,
} from './feed.ts';
import { goalsClientMessages, goalsServerMessages } from './goals.ts';
import { ideasClientMessages, ideasServerMessages } from './ideas.ts';
import { libraryClientMessages, libraryServerMessages } from './library.ts';
import { LinkErrorSchema, LinkPreviewSchema } from './links.ts';
import { requestsClientMessages, requestsServerMessages } from './requests.ts';
import { searchClientMessages, searchServerMessages } from './search.ts';
import { servicesClientMessages, servicesServerMessages } from './services.ts';
import { settingsClientMessages, settingsServerMessages } from './settings.ts';
import { opt, str, tagged } from './shape.ts';
import { systemFilesClientMessages, systemFilesServerMessages } from './system-files.ts';
import { TurnStateSchema } from './turn.ts';
import { MAX_SENT_LINKS } from './user-links.ts';

// In the page, zod probes for its JIT with new Function(''), which the CSP (no 'unsafe-eval') reports on every load.
if (typeof window !== 'undefined') z.config({ jitless: true });

const conversation = opt(str);
const requestId = opt(str);

/** The wire protocol's version, in the host's `welcome` and the page's `hello`. */
export const PROTOCOL_VERSION = 1;

/** The longest message the host takes, in UTF-16 code units. Pages stop a longer draft while it is typed. */
export const MAX_INPUT = 16_000;

/** At most this many images per message. */
export const MAX_IMAGES = 8;

/** The main chat's conversation id. Host events for main omit `conversation`; a page message may send either. */
export const MAIN = 'main';

/** Whether a `conversation` field (absent, or MAIN) names the main chat. */
export function isMain(conversation: string | undefined): boolean {
  return conversation === undefined || conversation === MAIN;
}

/** The longest topic title, in UTF-16 code units. */
export const MAX_TITLE = 120;

/** A topic (side chat) as the conversation list shows it. updatedAt: its latest activity, for sorting.
 * busy: a turn runs or waits in it. unread: something arrived since the user last had it open (a finished answer,
 * a failed or cut-off turn). waiting: the browser waits for the user there (a sign-in, a CAPTCHA). status: where it
 * stands (chat.ts TopicStatusSchema); absent from older hosts. */
export const TopicSchema = z.object({
  id: str,
  title: str,
  createdAt: str,
  updatedAt: str,
  pinned: z.boolean(),
  archived: z.boolean(),
  unread: z.boolean(),
  busy: z.boolean(),
  waiting: z.boolean(),
  status: opt(TopicStatusSchema),
});
export type Topic = z.infer<typeof TopicSchema>;

/** When a schedule runs, for the page to word in its language. once: the ISO instant; interval: every so many
 * minutes; daily: local 'HH:MM' (in the schedule's zone) on the ISO weekdays listed (1 = Monday … 7 = Sunday; all
 * when absent). */
export const ScheduleTimingSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('once'), at: str }),
  z.object({ type: z.literal('interval'), minutes: z.number() }),
  z.object({ type: z.literal('daily'), time: str, days: opt(z.array(z.number())) }),
]);
export type ScheduleTiming = z.infer<typeof ScheduleTimingSchema>;

/** A scheduled reminder or task as the page lists it. `when` and `ends` are already human text in the user's zone;
 * times are ISO. conversation: where it was created, and where it runs and posts. */
export const ScheduleViewSchema = z.object({
  id: str,
  conversation: str,
  title: str,
  kind: z.enum(['reminder', 'task']),
  status: z.enum(['active', 'paused', 'done', 'cancelled']),
  /** A reminder's message or a task's prompt. */
  text: str,
  /** The host's English wording of timing and of how it ends (a fallback; pages word `timing` themselves). */
  when: str,
  ends: str,
  timing: opt(ScheduleTimingSchema),
  /** ISO; no run starts after it. */
  until: opt(str),
  runCount: z.number(),
  maxRuns: opt(z.number()),
  nextAt: opt(str),
  lastRunAt: opt(str),
  lastResult: opt(str),
  lastStatus: opt(RunStatusSchema),
  running: opt(z.boolean()),
  /** The latest runs, oldest first; a run has no status until it ends. manual: started with Run now. */
  runs: opt(z.array(z.object({ at: str, status: opt(RunStatusSchema), result: opt(str), manual: opt(z.boolean()) }))),
});
export type ScheduleView = z.infer<typeof ScheduleViewSchema>;

/** A page's JavaScript dialog: its type (alert, confirm, prompt, beforeunload) and its message. */
export const BrowserDialogSchema = z.object({ type: str, message: str });
export type BrowserDialog = z.infer<typeof BrowserDialogSchema>;

/**
 * The heartbeat as the Schedule page lists it: the main chat's morning review (which checks HEARTBEAT.md) seen as one
 * schedule row, with Run now, Pause and Resume (never Cancel). `when` and `ends` are the host's English, like a
 * schedule's; nextAt is absent while paused (and with no model); lastRunAt and lastResult are the last review's.
 */
export const HeartbeatViewSchema = z.object({
  title: str,
  when: str,
  ends: str,
  status: z.enum(['active', 'paused']),
  nextAt: opt(str),
  lastRunAt: opt(str),
  lastResult: opt(str),
  running: opt(z.boolean()),
});
export type HeartbeatView = z.infer<typeof HeartbeatViewSchema>;

/** The model in use, for the composer bar and Settings. */
export const ModelStateSchema = z.object({
  /** Provider-qualified id, e.g. "deepseek/deepseek-v4.1-flash"; absent when none is configured. */
  model: opt(str),
});
export type ModelState = z.infer<typeof ModelStateSchema>;

/** How full one conversation's context was at its latest model step. Each conversation has its own. */
export const ContextUseSchema = z.object({ used: z.number(), window: z.number(), percent: z.number() });
export type ContextUse = z.infer<typeof ContextUseSchema>;

// Host → page ------------------------------------------------------------------------------------------------

export const ServerMessageSchema = z.discriminatedUnion('t', [
  /** The answer to hello. */
  tagged('welcome', { protocol: z.number(), agentName: str }),
  /** A failure the page shows. code is stable ('chat', 'input', 'auth', 'internal', …); message is worded by the host. */
  tagged('error', { code: str, message: str, requestId }),
  /** The newest page of history plus the turn as it is now, so a page that (re)connects mid-turn sees what one that
   * stayed connected sees. more: older items exist (conversation.older pages them in). */
  tagged('chat.reset', {
    items: z.array(WireChatItemSchema),
    more: z.boolean(),
    turn: TurnStateSchema,
    conversation,
    /** The conversation's context use; absent before its first model step. */
    context: opt(ContextUseSchema),
    /** Set when this reset answers a conversation.load. */
    requestId,
  }),
  /** The answer to conversation.older: the page just before its `before` item, oldest first. */
  tagged('chat.older', { requestId, items: z.array(WireChatItemSchema), more: z.boolean(), conversation }),
  /** An item was added or replaced (same id: replace in place). */
  tagged('chat.item', { item: WireChatItemSchema, conversation }),
  /** Text appended to a streaming agent item. */
  tagged('chat.delta', { id: str, delta: str, conversation }),
  /** The conversation's turn after a change. */
  TurnStateSchema.extend({ t: z.literal('chat.turn'), conversation }),
  ModelStateSchema.extend({ t: z.literal('chat.model') }),
  /** A conversation's context use after a model step (sent for every conversation, loaded or not). */
  tagged('chat.context', { conversation, context: ContextUseSchema }),
  /** Who controls the browser now: the agent, the user (takeover), or nobody. */
  tagged('browser.holder', { holder: z.enum(['agent', 'user', 'none']) }),
  /** The box's browser as its console sees it, sent after welcome and whenever it changes. connected: the console
   * reaches the browser; url: the page on screen ('' when none); title: its title (absent when none); dialog: the page's JavaScript dialog (alert, confirm,
   * prompt, beforeunload) waiting for an answer (browser.dialog); textFocus: a text field on the page, or the browser's
   * own address bar, has focus while the user holds the browser, so a phone shows its keyboard. */
  tagged('browser.state', {
    connected: z.boolean(),
    url: str,
    title: opt(str),
    dialog: opt(BrowserDialogSchema),
    textFocus: z.boolean(),
  }),
  /** The answer to link.preview: the page's card, or why there is none. */
  tagged('link.result', { requestId: str, preview: opt(LinkPreviewSchema), error: opt(LinkErrorSchema) }),
  /** Every topic, archived ones included, newest activity first; sent after welcome and whenever one changes. */
  tagged('chat.topics', { topics: z.array(TopicSchema) }),
  /** The answer to topic.create, sent once its first message is in it: the new topic's id. Its chat.reset follows to
   * the asking page. If the first message cannot be taken, no topic is left and only an `error` answers. */
  tagged('topic.created', { requestId: str, conversation: str }),
  /** Every schedule, all conversations, soonest first; sent after welcome and whenever one changes. */
  tagged('schedules', { schedules: z.array(ScheduleViewSchema) }),
  /** The heartbeat (HeartbeatViewSchema); sent after welcome and whenever it changes. */
  tagged('heartbeat', { heartbeat: HeartbeatViewSchema }),
  /** Activity across every conversation, newest first (at most 100), and the review's state; sent after welcome and
   * whenever they change. No entry carries its detail (activity.get asks for one's). */
  tagged('activity', { entries: z.array(ActivityEntrySchema), review: ReviewStateSchema }),
  /** The browser takeovers, newest first; sent after welcome and whenever they change. */
  tagged('takeovers', { takeovers: z.array(TakeoverSchema) }),
  /** The agent's identity for the Identity tab; sent after welcome and whenever it changes. */
  IdentitySchema.extend({ t: z.literal('identity') }),
  /** Something to pop up now (the review said something, a reminder went off); sent once, as it happens. */
  AgentNoticeSchema.extend({ t: z.literal('agent.notify') }),
  ...libraryServerMessages,
  ...systemFilesServerMessages,
  ...searchServerMessages,
  ...settingsServerMessages,
  ...servicesServerMessages,
  ...requestsServerMessages,
  ...feedServerMessages,
  ...chatgptServerMessages,
  ...goalsServerMessages,
  ...ideasServerMessages,
]);
export type ServerMessage = z.infer<typeof ServerMessageSchema>;
export type ServerMessageKind = ServerMessage['t'];
export type ServerMessageOf<K extends ServerMessageKind> = Extract<ServerMessage, { t: K }>;
export const SERVER_MESSAGE_KINDS: ReadonlySet<string> = new Set(
  ServerMessageSchema.options.map(option => option.shape.t.value),
);

/** `message` for a known, well-formed kind; `unknown` for a kind this page does not know (ignore it); `invalid` else. */
export function parseServerMessage(
  value: unknown,
):
  | { ok: true; message: ServerMessage }
  | { ok: false; unknown: true }
  | { ok: false; unknown: false; error: z.ZodError } {
  const t = value && typeof value === 'object' && !Array.isArray(value) ? (value as { t?: unknown }).t : undefined;
  if (typeof t === 'string' && !SERVER_MESSAGE_KINDS.has(t)) return { ok: false, unknown: true };
  const parsed = ServerMessageSchema.safeParse(value);
  return parsed.success ? { ok: true, message: parsed.data } : { ok: false, unknown: false, error: parsed.error };
}

// Page → host ------------------------------------------------------------------------------------------------

/** An attached image as sent: a data URL (the host checks type and size, saves it, and makes the thumbnail). */
export const OutgoingImageSchema = z.object({ data: str, name: opt(str) });
/** The files a message carries: uploads already in the Library (uploads.add), by reference. With files (or images)
 * the text may be empty. */
const files = opt(z.array(ChatFileSchema).max(MAX_FILES));

export const ClientMessageSchema = z.discriminatedUnion('t', [
  tagged('hello', { protocol: z.number() }),
  /** While a turn runs the message is steered into it; stop: true (Stop and send) ends the turn first. */
  tagged('chat.send', {
    text: str,
    images: opt(z.array(OutgoingImageSchema)),
    files,
    stop: opt(z.literal(true)),
    /** The URLs in the text whose card the user kept in the composer (user-links.ts); the host keeps those found in
     * the text. */
    links: opt(z.array(str).max(MAX_SENT_LINKS)),
    conversation,
    /** Echoed by an `error` that refuses this message, so the page puts the right text back in the composer. */
    requestId,
  }),
  tagged('chat.interrupt', { conversation }),
  /** Open a conversation: the host answers with its chat.reset (echoing requestId) or an `error` with requestId.
   * Main's reset comes after welcome without asking. */
  tagged('conversation.load', { requestId: str, conversation: str }),
  tagged('conversation.older', { requestId: str, before: str, conversation }),
  /** A new topic from the + in the list, created by its first message (topic.created answers). */
  tagged('topic.create', { requestId: str, text: str, images: opt(z.array(OutgoingImageSchema)), files }),
  /** Rename, pin or archive a topic (chat.topics shows the result). */
  tagged('topic.update', {
    requestId,
    conversation: str,
    title: opt(str),
    pinned: opt(z.boolean()),
    archived: opt(z.boolean()),
  }),
  /** Delete a topic and its history (the page has asked the user first). Main cannot be deleted. */
  tagged('topic.delete', { requestId, conversation: str }),
  /** The user has the topic open: clear its unread mark. */
  tagged('topic.markRead', { conversation: str }),
  /** Pause, resume, cancel or run a schedule now (schedules shows the result; an error echoes requestId). */
  tagged('schedule.action', {
    requestId,
    scheduleId: str,
    action: z.enum(['pause', 'resume', 'cancel', 'runNow']),
  }),
  /** Pause, resume or run the heartbeat now (heartbeat shows the result; an error echoes requestId). */
  tagged('heartbeat.action', { requestId, action: z.enum(['pause', 'resume', 'runNow']) }),
  /** The user takes the browser (noVNC) or hands it back. */
  tagged('browser.takeover', {}),
  tagged('browser.release', {}),
  /** The user answers the page's dialog (browser.state): OK (accept) or Cancel. The browser takes it only while the
   * user holds it. */
  tagged('browser.dialog', { accept: z.boolean() }),
  /** A link card asks for its page's Open Graph preview (link.result answers). */
  tagged('link.preview', { requestId: str, url: str }),
  ...libraryClientMessages,
  ...systemFilesClientMessages,
  ...searchClientMessages,
  ...settingsClientMessages,
  ...servicesClientMessages,
  ...requestsClientMessages,
  ...feedClientMessages,
  ...chatgptClientMessages,
  ...goalsClientMessages,
  ...ideasClientMessages,
]);
export type ClientMessage = z.infer<typeof ClientMessageSchema>;
export type ClientMessageKind = ClientMessage['t'];
export type ClientMessageOf<K extends ClientMessageKind> = Extract<ClientMessage, { t: K }>;

// Keep ChatImageSchema reachable from here for hosts that build items next to messages.
export { ChatImageSchema };
