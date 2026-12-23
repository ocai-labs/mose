// The right panel and the main chat's review: what happened in every conversation (Activity,
// with the feed entries the morning review reads), the browser takeovers, the agent's identity, and the notices a page
// pops up. Also the links that open a topic (a review's pointer to where something happened), and the page's request
// for one Activity entry's detail (activity.get): the `activity` list leaves every entry's detail out, so it stays
// small however busy the user is.
import { z } from 'zod';
import { ToolPresentationSchema } from './chat.ts';
import { kindsOf, opt, str, tagged } from './shape.ts';

/** One tool step of an Activity entry, as the chat shows it (a `tool` chat item without its kind and turn). */
export const ActivityStepSchema = z.object({
  id: str,
  tool: str,
  done: z.boolean(),
  success: opt(z.boolean()),
  presentation: opt(ToolPresentationSchema),
});
export type ActivityStep = z.infer<typeof ActivityStepSchema>;

/** One line of a note: the entry's step ids it covers (each id at most once in a note), what happened in plain words,
 * and whether it went as meant. */
export const ActivityNoteLineSchema = z.object({ ids: z.array(str), text: str, ok: z.boolean() });
export type ActivityNoteLine = z.infer<typeof ActivityNoteLineSchema>;

/**
 * The host's account of a turn, written after it by a hidden model call (only for turns that took a step): a short
 * title, a one-line outcome and the steps told in plain words (a step no line covers is told as it is). The host
 * keeps it whole; the `activity` list carries its title and summary, the entry's detail its lines.
 */
export const ActivityNoteSchema = z.object({
  title: str,
  summary: str,
  lines: z.array(ActivityNoteLineSchema),
});
export type ActivityNote = z.infer<typeof ActivityNoteSchema>;

/**
 * An Activity entry's detail (the task dialog), each part optional, sent only when a page asks (activity.get):
 * request, the user's message that started it; steps, what the agent did, in order; reply, its answer (Markdown);
 * lines, the host's note's lines (ActivityNoteSchema), by which the page tells the steps.
 */
export const ActivityDetailSchema = z.object({
  request: opt(str),
  steps: opt(z.array(ActivityStepSchema)),
  reply: opt(str),
  lines: opt(z.array(ActivityNoteLineSchema)),
});
export type ActivityDetail = z.infer<typeof ActivityDetailSchema>;

/**
 * One line of Activity. kind: a turn (the user's), a scheduled run, a reminder going off, or the main chat's review.
 * title and summary are plain text; at is ISO. turnId/scheduleId: where it came from. kept: it stayed in its
 * conversation's history (a quiet run or review was dropped and lives only here).
 * review: whether the morning review reads it (pending), has read it (reviewed), or the user saw it first (seen);
 * absent: it never goes to the review. count: on a review's own row, how many entries it read.
 * note: the title and summary of the host's account of it (ActivityNoteSchema); a turn row's title and summary as
 * pages get them are already these (the review reads the stored ones). Its detail is not here: activity.get asks.
 */
export const ActivityEntrySchema = z.object({
  id: str,
  conversation: str,
  kind: z.enum(['turn', 'run', 'reminder', 'review']),
  title: str,
  summary: str,
  at: str,
  status: z.enum(['done', 'no_change', 'needs_user', 'blocked', 'failed', 'interrupted', 'sent', 'quiet', 'said']),
  turnId: opt(str),
  scheduleId: opt(str),
  kept: z.boolean(),
  review: opt(z.enum(['pending', 'reviewed', 'seen'])),
  count: opt(z.number()),
  note: opt(ActivityNoteSchema.pick({ title: true, summary: true })),
  /** What its steps were, for a page that lists only the entries that took one (the iOS app's Activity) and picks
   * their icon: how many, whether one used the browser, whether one failed. Absent: it took none. */
  took: opt(z.object({ steps: z.number().int().positive(), browser: z.boolean(), failed: z.boolean() })),
});
export type ActivityEntry = z.infer<typeof ActivityEntrySchema>;

export const feedClientMessages = [
  /** One Activity entry's detail, for its dialog: activity.detail answers, or an `input` error for an entry the host
   * no longer keeps. */
  tagged('activity.get', { requestId: str, id: str }),
] as const;

export const feedServerMessages = [
  /** The answer to activity.get. */
  tagged('activity.detail', { requestId: str, id: str, detail: ActivityDetailSchema }),
] as const;

export const FEED_KINDS = kindsOf(feedClientMessages);

/** The review's state: when it runs next and last ran (ISO), whether it is quiet hours now, and entries waiting. */
export const ReviewStateSchema = z.object({
  nextAt: opt(str),
  lastAt: opt(str),
  quiet: z.boolean(),
  pending: z.number(),
  /** A review turn is going in main now. */
  running: z.boolean().optional(),
});
export type ReviewState = z.infer<typeof ReviewStateSchema>;

/** One browser takeover: when the user took it and gave it back (ISO; absent while they hold it), and for which
 * conversation's wait, if any. url: the page the browser was on when the user took it (no query string); reason: what
 * that wait asked of the user, in the host's words (absent: the user took it on their own). */
export const TakeoverSchema = z.object({
  tookOverAt: str,
  returnedAt: opt(str),
  conversation: opt(str),
  url: opt(str),
  reason: opt(str),
});
export type Takeover = z.infer<typeof TakeoverSchema>;

/** What the last memory consolidation that ran through did: each file it changed with a note, the inbox candidates it
 * left for a later run, and the ones it turned down. */
export const ConsolidationReportSchema = z.object({
  changed: z.array(z.object({ path: str, note: str })),
  kept: z.number().int().nonnegative(),
  rejected: z.number().int().nonnegative(),
});
export type ConsolidationReport = z.infer<typeof ConsolidationReportSchema>;

/** The agent as the Identity tab shows it: its name, its birthday (when SOUL.md was made), when the rest of memory last
 * changed, the last consolidation (its time, and its report when the host kept one) and the candidate notes waiting in
 * the inbox. Times are ISO. */
export const IdentitySchema = z.object({
  name: str,
  bornAt: opt(str),
  memoryUpdatedAt: opt(str),
  consolidation: opt(z.object({ at: str, report: opt(ConsolidationReportSchema) })),
  inboxCount: z.number().int().nonnegative(),
  /** The newest nightly reflection (memory/dreams/<date>.md): its day, the host's counts and its first move. */
  dream: opt(
    z.object({
      date: str,
      path: str,
      userTurns: z.number().int().nonnegative(),
      correctionFreeRate: z.number().min(0).max(1),
      firstMove: opt(str),
    }),
  ),
});
export type Identity = z.infer<typeof IdentitySchema>;

/** Something a page pops up (and, in the background, a desktop notification): the review said something, or a
 * reminder went off. conversation: where to open it. */
export const AgentNoticeSchema = z.object({
  kind: z.enum(['review', 'reminder']),
  title: str,
  text: str,
  at: str,
  conversation: str,
});
export type AgentNotice = z.infer<typeof AgentNoticeSchema>;

const TOPIC_HREF = '#topic/';

/** The link that opens a topic in the page (a review's pointer). */
export const topicHref = (id: string): string => `${TOPIC_HREF}${encodeURIComponent(id)}`;

/** The topic id a topicHref names; undefined for any other href (or a malformed one). */
export function topicOfHref(href: string): string | undefined {
  if (!href.startsWith(TOPIC_HREF)) return undefined;
  const encoded = href.slice(TOPIC_HREF.length);
  if (!encoded) return undefined;
  try {
    return decodeURIComponent(encoded);
  } catch {
    return undefined;
  }
}
