// Chat items: what a conversation's history is made of, as the page shows it.
// The host's transcript is the source of truth; the page only renders these.
import { z } from 'zod';
import { RequestItemSchema } from './requests.ts';
import { TaskReportSchema } from './task-report.ts';
import { MAX_SENT_LINKS } from './user-links.ts';

const str = z.string();
const opt = <T extends z.ZodType>(schema: T) => z.exactOptional(schema);

/** commentary: the agent's narration between tool calls, shown quieter than the answer. */
export const MessagePhaseSchema = z.enum(['commentary', 'final_answer']);

/** A step card's state: the agent is on it, it is the user's turn (the user holds the browser), or it ended. */
export const ToolStatusSchema = z.enum(['running', 'user_turn', 'done', 'error', 'cancelled']);

/**
 * What the page shows for a tool step. The host fills it from an allowlist of fields (never the raw arguments) and
 * strips tokens, keys and URL query strings before it leaves the host.
 */
export const ToolPresentationSchema = z.object({
  /** User-facing step title in the page's language, e.g. "Open page". */
  title: opt(str),
  detail: opt(str),
  url: opt(str),
  status: opt(ToolStatusSchema),
  /** A small image of the page after a browser step; the host keeps it on a run's latest step only. */
  thumbnail: opt(str),
  /** A delegated task's report (task-report.ts), on the card of the call that ran it (browser_task). Absent on other
   * steps, and on a task's card until the host has one. */
  report: opt(TaskReportSchema),
});

/** At most this many sources per reply. */
export const MAX_SOURCES = 20;

/** A page a reply cites (the model's web search found it): http(s), no credentials; title as the page gives it. */
export const ChatSourceSchema = z.object({ url: str, title: opt(str) });

/** Where a reply cites one of its sources: `at`, a UTF-16 offset into its text just after the cited words (a cite mark
 * there included, reply-marks.ts); `source`, an index into its `sources`. */
export const ChatCiteSchema = z.object({ at: z.number(), source: z.number() });

/**
 * A topic's state, for the topic list. running: a turn runs or waits for a slot; needs_user: it waits for the user (a
 * question card, the browser); idle: no turn has ended yet; done, blocked (stopped) and failed: how its last turn
 * ended; archived.
 */
export const TopicStatusSchema = z.enum(['running', 'idle', 'needs_user', 'blocked', 'done', 'failed', 'archived']);
export type TopicStatus = z.infer<typeof TopicStatusSchema>;

/** An image the user attached: a small data-URL thumbnail for the chat, and where the host saved the original. */
export const ChatImageSchema = z.object({ thumb: str, path: opt(str), name: opt(str) });

/** At most this many files (or folders) per message. */
export const MAX_FILES = 5;

/**
 * A file or folder the user attached to a message: an upload, already in the Library (library.ts, UploadListing), named
 * by its /work/uploads path, which is what the agent gets. kind is its type as the listing gives it ('pdf', 'folder',
 * …), size its bytes when known, files a folder's file count.
 */
export const ChatFileSchema = z.object({
  path: str,
  name: str,
  kind: str,
  size: opt(z.number()),
  files: opt(z.number()),
});

/** How a scheduled run ended. sent: a reminder was posted; no_change: a task found nothing new (its turn is dropped
 * from history); needs_user / blocked: it needs the user or cannot go on; skipped: it did not run (see the reason). */
export const RunStatusSchema = z.enum(['sent', 'done', 'no_change', 'needs_user', 'blocked', 'failed', 'skipped']);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const ChatItemSchema = z.discriminatedUnion('kind', [
  /** turnId: the turn the message went into, so a message sent mid-turn stays in that turn's task. */
  z.object({
    id: str,
    kind: z.literal('user'),
    text: str,
    at: str,
    turnId: opt(str),
    images: opt(z.array(ChatImageSchema)),
    files: opt(z.array(ChatFileSchema)),
    /** The URLs in the text whose card the user kept in the composer (user-links.ts): one card each after the bubble. */
    links: opt(z.array(str).max(MAX_SENT_LINKS)),
  }),
  /** done: false while it streams (chat.delta appends to text). */
  z.object({
    id: str,
    kind: z.literal('agent'),
    text: str,
    done: z.boolean(),
    at: opt(str),
    turnId: opt(str),
    phase: opt(MessagePhaseSchema),
    /** The pages the reply cites, in the order they were cited; the page shows them under it. */
    sources: opt(z.array(ChatSourceSchema).max(MAX_SOURCES)),
    /** Where in the text each citation is, when the model's service says (the app's inline citations). */
    cites: opt(z.array(ChatCiteSchema)),
  }),
  /** One tool call. `tool` is the tool's name; the page groups consecutive steps and shows `presentation`. */
  z.object({
    id: str,
    kind: z.literal('tool'),
    tool: str,
    done: z.boolean(),
    turnId: opt(str),
    success: opt(z.boolean()),
    presentation: opt(ToolPresentationSchema),
  }),
  /** A line from the host itself (not the model), e.g. "The browser restarted". Worded by the host. */
  z.object({ id: str, kind: z.literal('notice'), text: str, at: opt(str) }),
  /** The divider where the host started a new context window: what the agent carried over, at most
   * MAX_WINDOW_SUMMARY characters. Everything above it stays in the history; the model now sees the summary. */
  z.object({ id: str, kind: z.literal('window'), at: str, summary: opt(str) }),
  /** A reminder going off: the host posts its text at its time, no model turn. late: it went off after its time (the
   * host was off); slot: the time it was due, for the page to word that. */
  z.object({
    id: str,
    kind: z.literal('reminder'),
    scheduleId: str,
    title: str,
    text: str,
    at: str,
    late: opt(z.literal(true)),
    slot: opt(str),
  }),
  /** The header of a scheduled task's run in its conversation (the run's prompt itself is not shown). n: its number
   * among that task's runs; status: set when the run ends. late: a missed time caught up; manual: Run now. */
  z.object({
    id: str,
    kind: z.literal('run'),
    scheduleId: str,
    title: str,
    turnId: str,
    at: str,
    n: z.number(),
    late: opt(z.literal(true)),
    manual: opt(z.literal(true)),
    status: opt(RunStatusSchema),
  }),
  /** A card that needs the user's own hand (requests.ts). */
  RequestItemSchema,
  /** A Markdown document the agent wrote; the card opens it (doc.get). updatedAt: ISO. */
  z.object({ id: str, kind: z.literal('doc'), docId: str, title: str, summary: str, updatedAt: str }),
]);

/** The longest summary a window divider shows, in characters. */
export const MAX_WINDOW_SUMMARY = 1200;

export type MessagePhase = z.infer<typeof MessagePhaseSchema>;
export type ToolStatus = z.infer<typeof ToolStatusSchema>;
export type ToolPresentation = z.infer<typeof ToolPresentationSchema>;
export type ChatImage = z.infer<typeof ChatImageSchema>;
export type ChatSource = z.infer<typeof ChatSourceSchema>;
export type ChatCite = z.infer<typeof ChatCiteSchema>;
export type ChatFile = z.infer<typeof ChatFileSchema>;
export type ChatItem = z.infer<typeof ChatItemSchema>;
export type ChatItemKind = ChatItem['kind'];

export const CHAT_ITEM_KINDS: ReadonlySet<string> = new Set(
  ChatItemSchema.options.map(option => option.shape.kind.value),
);

/**
 * A chat item on the wire: a known kind must have its shape; an unknown kind (a newer host) needs only id and kind,
 * and the page skips it. So adding an item kind never breaks an older page.
 */
export const WireChatItemSchema = z.custom<ChatItem>(
  value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const { id, kind } = value as { id?: unknown; kind?: unknown };
    if (typeof kind === 'string' && !CHAT_ITEM_KINDS.has(kind)) return typeof id === 'string';
    return ChatItemSchema.safeParse(value).success;
  },
  { message: 'invalid chat item' },
);
