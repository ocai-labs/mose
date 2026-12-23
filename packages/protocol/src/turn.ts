// Turn state: one conversation's turn, whole. Pages replace what they have and never merge.
import { z } from 'zod';

const str = z.string();
const opt = <T extends z.ZodType>(schema: T) => z.exactOptional(schema);

/**
 * preparing: the host accepted the message, the first model call has not started streaming.
 * thinking: a model call is running and nothing streams yet. working: a tool runs. answering: text streams.
 * stopping: Stop was asked for and the turn has not ended. idle: no turn; `last` says how the previous one ended.
 */
export const TurnPhaseSchema = z.enum(['idle', 'preparing', 'thinking', 'working', 'answering', 'stopping']);

/** The activity keys this version sends; a newer host may send others, which pages show by `text` alone. */
export const ACTIVITY_KEYS = [
  'preparing',
  'thinking',
  'answering',
  'tool',
  'awaiting.request',
  'awaiting.browser',
  'user.browser',
  'stopping',
] as const;

/**
 * The one line saying what the agent is doing, already chosen and worded by the host (a pending wait wins, then
 * stopping, the running tool, answering, thinking). Pages show `text`; `key` (and `tool`) only pick icons and styling.
 */
export const TurnActivitySchema = z.object({ key: str, tool: opt(str), text: str });

export const NeedsUserReasonSchema = z.enum(['captcha', 'blocked', 'login_required', 'unexpected']);

/**
 * Something the user can act on; one at a time per conversation: a request card (itemId, its type) or the browser
 * wait (a sign-in or a CAPTCHA). holder: who has the browser now. text: the host's user-facing reason.
 */
export const TurnPendingSchema = z.object({
  id: str,
  kind: z.enum(['browser', 'request']),
  type: opt(str),
  itemId: opt(str),
  reason: opt(NeedsUserReasonSchema),
  text: opt(str),
  holder: opt(z.enum(['agent', 'user'])),
});

export const TurnOutcomeSchema = z.enum(['completed', 'interrupted', 'failed']);

/**
 * Why Send is off when it is not the turn itself. noModel: no model provider or key is configured. A newer host may
 * send other values, which pages treat as no reason.
 */
export const TurnBlockedSchema = z.enum(['noModel']);

/**
 * seq increases per conversation; a snapshot with a lower seq than one already applied is stale and dropped.
 * input: whether Send is enabled (a message sent while the turn runs is steered into it: the host decides).
 * canInterrupt: Stop shows. last: only while idle.
 */
export const TurnStateSchema = z.object({
  seq: z.number(),
  turnId: opt(str),
  phase: TurnPhaseSchema,
  activity: opt(TurnActivitySchema),
  pending: opt(TurnPendingSchema),
  last: opt(z.object({ outcome: TurnOutcomeSchema, detail: opt(str), at: str })),
  canInterrupt: z.boolean(),
  input: z.enum(['send', 'none']),
  blocked: opt(str),
});

export type TurnPhase = z.infer<typeof TurnPhaseSchema>;
export type ActivityKey = (typeof ACTIVITY_KEYS)[number];
export type TurnActivity = z.infer<typeof TurnActivitySchema>;
export type NeedsUserReason = z.infer<typeof NeedsUserReasonSchema>;
export type TurnPending = z.infer<typeof TurnPendingSchema>;
export type TurnOutcome = z.infer<typeof TurnOutcomeSchema>;
export type TurnBlocked = z.infer<typeof TurnBlockedSchema>;
export type TurnState = z.infer<typeof TurnStateSchema>;

export const IDLE_TURN: TurnState = { seq: 0, phase: 'idle', canInterrupt: false, input: 'send' };
