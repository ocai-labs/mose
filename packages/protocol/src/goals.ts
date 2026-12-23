// Goals (apps/host/src/goals): something the user pursues over time, the scheduled tasks that track it,
// its latest progress and a dated timeline. The agent creates and updates them in chat (goal_* tools); the Goals page
// lists them (agent.goals, pushed), opens one (goal.get) and changes its status (goal.setStatus).
import { z } from 'zod';
import { RunStatusSchema } from './chat.ts';
import { kindsOf, opt, str, tagged } from './shape.ts';

const requestId = str;
const goalId = str.min(1).max(64);

export const GOAL_CATEGORIES = [
  'health',
  'relationships',
  'finance',
  'career',
  'interests',
  'productivity',
  'other',
] as const;
export const GoalCategorySchema = z.enum(GOAL_CATEGORIES);
export type GoalCategory = z.infer<typeof GoalCategorySchema>;

/** active: tracked; paused: its tasks are paused too; done / dropped: ended, its tasks cancelled. */
export const GoalStatusSchema = z.enum(['active', 'paused', 'done', 'dropped']);
export type GoalStatus = z.infer<typeof GoalStatusSchema>;

/** created; progress (the agent's update); note; status (a change, by whom in the text); run (a linked task's run
 * ended: its status and result); link (a task or a side chat was linked); thread (a linked side chat finished work
 * while the user was away: its title and answer); edit (the agent changed the title or the description). */
export const GoalEventSchema = z.object({
  at: str,
  kind: z.enum(['created', 'progress', 'note', 'status', 'run', 'link', 'thread', 'edit']),
  text: str,
  scheduleId: opt(str),
  /** The side chat (a topic id) of a thread event, or of a link event that linked one. */
  conversation: opt(str),
  status: opt(RunStatusSchema),
});
export type GoalEvent = z.infer<typeof GoalEventSchema>;

/** A goal as the list shows it. latest: the newest progress line, else the newest event; scheduleIds: the tasks that
 * track it (the page has them from `schedules`); conversation: where it was set (main or a topic). */
export const GoalSummarySchema = z.object({
  id: str,
  title: str,
  category: GoalCategorySchema,
  status: GoalStatusSchema,
  latest: opt(str),
  latestAt: opt(str),
  percent: opt(z.number().int().min(0).max(100)),
  scheduleIds: z.array(str),
  conversation: str,
  createdAt: str,
  updatedAt: str,
});
export type GoalSummary = z.infer<typeof GoalSummarySchema>;

/** What the goal is, as the agent wrote it with the user: what (required), why, success, constraints, tracking. */
export const GoalDescriptionSchema = z.object({
  what: str,
  why: opt(str),
  success: opt(str),
  constraints: opt(str),
  tracking: opt(str),
});
export type GoalDescription = z.infer<typeof GoalDescriptionSchema>;

/** The latest progress the agent wrote: its line, a percent when measurable, and a checklist of steps. */
export const GoalProgressSchema = z.object({
  text: str,
  percent: opt(z.number().int().min(0).max(100)),
  checklist: opt(z.array(z.object({ text: str, done: z.boolean() }))),
  at: str,
});
export type GoalProgress = z.infer<typeof GoalProgressSchema>;

/** A side chat (topic) linked to a goal: its id, title, and status as the side chat list has it (TopicStatusSchema); a
 * page reads a word it does not know as none. */
export const GoalThreadSchema = z.object({ conversation: str, title: str, status: opt(str) });
export type GoalThread = z.infer<typeof GoalThreadSchema>;

/** One goal opened: its description and timeline, newest first; its latest progress and its linked side chats. */
export const GoalDetailSchema = GoalSummarySchema.extend({
  description: GoalDescriptionSchema,
  timeline: z.array(GoalEventSchema),
  progress: opt(GoalProgressSchema),
  threads: opt(z.array(GoalThreadSchema)),
});
export type GoalDetail = z.infer<typeof GoalDetailSchema>;

export const goalsClientMessages = [
  /** Answers goal.listing. */
  tagged('goal.list', { requestId }),
  /** Answers goal.detail; an unknown id is refused as `input`. */
  tagged('goal.get', { requestId, goalId }),
  /** The user changes a goal's status on the page: pausing pauses its tasks, resuming resumes them, done and dropped
   * cancel them. Answers goal.detail. */
  tagged('goal.setStatus', { requestId, goalId, status: GoalStatusSchema }),
] as const;

export const goalsServerMessages = [
  tagged('goal.listing', { requestId, goals: z.array(GoalSummarySchema) }),
  tagged('goal.detail', { requestId, goal: GoalDetailSchema }),
  /** Every goal, newest change first; sent after welcome and whenever one changes. */
  tagged('agent.goals', { goals: z.array(GoalSummarySchema) }),
] as const;

export const GOALS_KINDS = kindsOf(goalsClientMessages);
