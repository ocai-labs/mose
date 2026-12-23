// A delegated task's report: what a worker agent (the browser agent today, a phone agent later) hands back in fixed
// fields instead of free text, so its step card can show the facts verbatim and the chat reply can cite them.
import { z } from 'zod';

const str = z.string();
const opt = <T extends z.ZodType>(schema: T) => z.exactOptional(schema);

/** The worker that ran a delegated task. */
export const TaskKindSchema = z.enum(['browser', 'phone']);

/**
 * Where a delegated task stands. paused: a user message stopped it at a step boundary, and the chat agent can continue
 * it; waiting_user: it needs something only the user can do (see needsUser).
 */
export const TaskStatusSchema = z.enum(['running', 'paused', 'waiting_user', 'done', 'failed', 'cancelled']);

/** One fact the worker read on a page, with that page's URL. id: what the chat reply cites it by (f1, f2, …). */
export const TaskFindingSchema = z.object({ id: str, fact: str, url: str });

/**
 * A delegated task's report. findings: in the order found; finalUrl: the page it ended on; unfinished: what it did
 * not get to; needsUser: what only the user can do (a code, a sign-in, a choice), absent when nothing.
 */
export const TaskReportSchema = z.object({
  taskId: str,
  kind: TaskKindSchema,
  status: TaskStatusSchema,
  findings: z.array(TaskFindingSchema),
  finalUrl: opt(str),
  unfinished: opt(str),
  needsUser: opt(str),
});

export type TaskKind = z.infer<typeof TaskKindSchema>;
export type TaskStatus = z.infer<typeof TaskStatusSchema>;
export type TaskFinding = z.infer<typeof TaskFindingSchema>;
export type TaskReport = z.infer<typeof TaskReportSchema>;
