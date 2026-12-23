// The model's goal tools (goals.ts). Setting a goal up, linking its tasks and changing its status act on the user's
// wishes, so only a turn the user started may do them (the host checks it, not the prompt); a turn the host
// started (a scheduled run, the review) may still list goals and write progress and notes, which is what a run that
// tracks one finds, and read one (goal_get). Each result carries the facts the model words for the user.
import { GOAL_CATEGORIES, type GoalCategory, type GoalStatus } from '@mose/protocol';
import { z } from 'zod';
import { localStamp } from '../shared/time.ts';
import { type HostTool, ToolError, type TurnScope, textOutcome } from '../tools/host-tool.ts';
import { GoalError, type GoalRecord, type Goals } from './goals.ts';

const json = (value: unknown) => textOutcome(true, JSON.stringify(value));

const field = (max: number, what: string) => z.string().max(max).optional().describe(what);
const DESCRIPTION = {
  what: z.string().min(1).max(2000).describe('The specific outcome the user wants, measurable where it can be'),
  why: field(1000, 'Why the user wants it'),
  success: field(1000, 'When it counts as done, with a deadline if there is one'),
  constraints: field(1000, 'Budget, time, things to avoid; never pay or submit anything without asking'),
  tracking: field(1000, 'How and how often to check on it'),
};

/** The user's own turn: a goal changes only on their word. */
function ownTurn(scope: TurnScope, tool: string) {
  if (scope.startedBy !== 'user' || scope.startedAs)
    throw new ToolError(`${tool} needs the user's own message; ask them in chat.`);
}

/** Runs `act`; a goal's refusal goes to the model as its reason. */
function goalCall<T>(act: () => T): T {
  try {
    return act();
  } catch (error) {
    if (error instanceof GoalError) throw new ToolError(error.message);
    throw error;
  }
}

const brief = (goal: GoalRecord) => ({
  goalId: goal.id,
  title: goal.title,
  status: goal.status,
  ...(goal.progress ? { progress: goal.progress.text } : {}),
  ...(goal.progress?.checklist ? { checklist: goal.progress.checklist } : {}),
  scheduleIds: goal.scheduleIds,
  ...(goal.threadIds?.length ? { sideChats: goal.threadIds } : {}),
});

type CreateInput = {
  title: string;
  category: GoalCategory;
  what: string;
  why?: string | undefined;
  success?: string | undefined;
  constraints?: string | undefined;
  tracking?: string | undefined;
};

const createTool = (goals: Goals): HostTool<CreateInput> => ({
  name: 'goal_create',
  description:
    'Set up a goal the user pursues over time (a price to watch, an application to see through, a habit), once they have said what they want. Then create the scheduled tasks that track it and goal_link each one.',
  inputSchema: z.object({
    title: z.string().min(1).max(60).describe('A short title, at most 60 characters'),
    category: z.enum(GOAL_CATEGORIES),
    ...DESCRIPTION,
  }),
  execute: async ({ title, category, ...description }, { scope }) => {
    ownTurn(scope, 'goal_create');
    const goal = goalCall(() => goals.create({ title, category, description }, scope.conversation));
    return json({ created: true, ...brief(goal), next: 'Link the tasks that track it with goal_link.' });
  },
});

type LinkInput = { goalId: string; scheduleId?: string | undefined; sideChat?: boolean | undefined };

const linkTool = (goals: Goals): HostTool<LinkInput> => ({
  name: 'goal_link',
  description:
    'Make a scheduled task track a goal (scheduleId): each of its runs then shows on the goal’s timeline. Or, in a side chat, link this side chat to the goal (sideChat: true): the goal lists it, and what it finishes while the user is away shows on the timeline.',
  inputSchema: z.object({
    goalId: z.string().min(1).max(64),
    scheduleId: z.string().min(1).max(100).optional(),
    sideChat: z.boolean().optional().describe('Link the side chat this turn runs in'),
  }),
  execute: async ({ goalId, scheduleId, sideChat }, { scope }) => {
    ownTurn(scope, 'goal_link');
    if (Boolean(scheduleId) === Boolean(sideChat)) throw new ToolError('Give either scheduleId or sideChat: true.');
    const goal = goalCall(() =>
      scheduleId ? goals.link(goalId, scheduleId) : goals.linkTopic(goalId, scope.conversation),
    );
    return json({ linked: true, ...brief(goal) });
  },
});

type UpdateInput = {
  goalId: string;
  progress?: string | undefined;
  percent?: number | undefined;
  checklist?: { text: string; done: boolean }[] | undefined;
  note?: string | undefined;
  status?: GoalStatus | undefined;
  title?: string | undefined;
} & Partial<Omit<CreateInput, 'title' | 'category'>>;

const updateTool = (goals: Goals): HostTool<UpdateInput> => ({
  name: 'goal_update',
  description:
    "Record a goal's latest progress (one line, with percent when it is measurable, and a checklist of its steps when it has some: the whole list each time) or a note, change what it is, or change its status: paused pauses its tasks, done and dropped cancel them. Changing what it is or its status needs the user's own message.",
  inputSchema: z.object({
    goalId: z.string().min(1).max(64),
    progress: z.string().max(200).optional().describe('One line: where it stands now'),
    percent: z.number().int().min(0).max(100).optional(),
    checklist: z
      .array(z.object({ text: z.string().min(1).max(200), done: z.boolean() }))
      .max(20)
      .optional()
      .describe('The steps toward the goal, each done or not'),
    note: z.string().max(300).optional().describe('Something worth keeping on the timeline'),
    status: z.enum(['active', 'paused', 'done', 'dropped']).optional(),
    title: z.string().min(1).max(60).optional(),
    ...Object.fromEntries(Object.entries(DESCRIPTION).map(([key, schema]) => [key, schema.optional()])),
  }) as z.ZodType<UpdateInput>,
  execute: async ({ goalId, progress, percent, checklist, note, status, title, ...description }, { scope }) => {
    const changesWhat = title !== undefined || Object.values(description).some(value => value !== undefined);
    if (changesWhat || status) ownTurn(scope, 'Changing a goal');
    goalCall(() =>
      goals.update(goalId, {
        title,
        ...(changesWhat ? { description } : {}),
        progress,
        percent,
        checklist,
        note,
      }),
    );
    const goal = status ? goalCall(() => goals.setStatus(goalId, status, 'agent')) : goals.get(goalId)!;
    return json({ updated: true, ...brief(goal) });
  },
});

const listTool = (goals: Goals): HostTool<Record<string, never>> => ({
  name: 'goal_list',
  description: "The user's goals: id, title, status, latest progress and the tasks that track each.",
  inputSchema: z.object({}),
  execute: async () =>
    json({
      goals: goals.list().map(goal => ({
        goalId: goal.id,
        title: goal.title,
        category: goal.category,
        status: goal.status,
        ...(goal.latest ? { latest: goal.latest } : {}),
        scheduleIds: goal.scheduleIds,
        what: goals.get(goal.id)?.description.what,
      })),
    }),
});

/** The newest timeline events goal_get returns. */
const RECENT_EVENTS = 20;

const getTool = (goals: Goals): HostTool<{ goalId: string }> => ({
  name: 'goal_get',
  description:
    'One goal in full: what it is, its progress, the tasks that track it (with their next run and last result), its side chats and its recent timeline, newest first.',
  inputSchema: z.object({ goalId: z.string().min(1).max(64) }),
  execute: async ({ goalId }) => {
    const detail = goalCall(() => goals.detail(goalId));
    const local = (at: string) => localStamp(Date.parse(at));
    return json({
      goalId: detail.id,
      title: detail.title,
      category: detail.category,
      status: detail.status,
      description: detail.description,
      ...(detail.progress ? { progress: detail.progress } : {}),
      schedules: goals.tracking(goalId).map(task => ({
        scheduleId: task.id,
        title: task.title,
        kind: task.kind,
        status: task.status,
        ...(task.nextAt && task.status === 'active' ? { nextRunLocal: local(task.nextAt) } : {}),
        ...(task.lastResult ? { lastResult: task.lastResult } : {}),
      })),
      ...(detail.threads?.length
        ? {
            sideChats: detail.threads.map(({ conversation, title, status }) => ({
              conversation,
              title,
              ...(status ? { status } : {}),
            })),
          }
        : {}),
      recent: detail.timeline.slice(0, RECENT_EVENTS).map(event => ({
        at: local(event.at),
        kind: event.kind,
        text: event.text,
      })),
    });
  },
});

const logTool = (goals: Goals): HostTool<{ goalId: string; text: string }> => ({
  name: 'goal_log',
  description:
    "Record an important decision or event on a goal's timeline. The runs of its tasks and what its side chats finish are recorded by themselves.",
  inputSchema: z.object({
    goalId: z.string().min(1).max(64),
    text: z.string().min(1).max(300).describe('One sentence, at most 300 characters'),
  }),
  execute: async ({ goalId, text }) => {
    const goal = goalCall(() => goals.update(goalId, { note: text }));
    return json({ logged: true, ...brief(goal) });
  },
});

export function goalTools(goals: Goals): HostTool[] {
  return [
    createTool(goals),
    linkTool(goals),
    updateTool(goals),
    listTool(goals),
    getTool(goals),
    logTool(goals),
  ] as HostTool[];
}
