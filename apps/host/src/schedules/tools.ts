// The model's schedule tools. A schedule belongs to the conversation whose turn created it
// and runs there. Only a turn the user started, with their own message in it, may create one or update or cancel any
// schedule (the host checks it, not the prompt); a turn with a scheduled run's origin (the run, a hand-back
// after it) never creates one and may only change or cancel its own schedule, also after the user wrote into it. A
// turn the host started (a run, the review) stays the host's here when the user writes into it: its input carried text
// they never wrote, so the model asks them to say it again in a new message. Listing is free. run_report sets a
// run's status, and only in a turn of a scheduled run. Every result carries the facts the model words for the user:
// when, when it ends, the next run in local time, runs per day and what it costs.
import { z } from 'zod';
import { localDate, localTime } from '../shared/time.ts';
import { type HostTool, ToolError, type TurnScope, textOutcome } from '../tools/host-tool.ts';
import type { ReportStatus, ScheduleControl, ScheduleInput, ScheduleRuns } from './runs.ts';
import type { Schedule, ScheduleWhen } from './types.ts';

/** The scheduler's wording of a schedule (task 1's describeWhen, describeEnds, runsPerDay). */
export interface ScheduleDescribe {
  when(when: ScheduleWhen, zone: string): string;
  ends(s: Schedule, zone: string): string;
  runsPerDay(when: ScheduleWhen): number | undefined;
}

export interface ScheduleToolsDeps {
  scheduler(): ScheduleControl;
  runs: Pick<ScheduleRuns, 'report'>;
  describe: ScheduleDescribe;
  /** The user's zone, for local times in results. */
  zone(): string;
  /** A refusal the scheduler words itself (its ScheduleError); its message goes to the model as is. */
  isScheduleError?(error: unknown): boolean;
  now?(): number;
}

export const SCHEDULE_COST = 'A reminder costs nothing; each task run is one model turn on your API key.';
/** A task that runs once. */
export const ONCE_COST = 'It runs once: one model turn on your API key.';
/** Ended schedules stay in schedule_list this long. */
const ENDED_LISTED_MS = 7 * 86_400_000;

const local = z.string().min(1).max(40);
const whenSchema = z
  .object({
    at: local.optional().describe('Once, at this local time: YYYY-MM-DD HH:MM'),
    everyMinutes: z
      .number()
      .int()
      .min(1)
      .max(100_000)
      .optional()
      .describe('Every so many minutes (the host sets a minimum, normally 15)'),
    daily: local.optional().describe('Every day at this local time: HH:MM (24-hour clock)'),
    days: z
      .array(z.number().int().min(1).max(7))
      .max(7)
      .optional()
      .describe('With daily: only on these weekdays, 1 = Monday … 7 = Sunday'),
  })
  .describe("When it runs, in the user's local time: exactly one of at, everyMinutes or daily");

const fields = {
  title: z.string().min(1).max(60).describe('A short title'),
  message: z.string().min(1).max(2000).optional().describe('reminder: what the user is told at its time'),
  prompt: z
    .string()
    .min(1)
    .max(4000)
    .optional()
    .describe('task: what each run does, on its own: what to check, where, and which changes are worth telling'),
  until: local
    .optional()
    .describe('Optional end, local YYYY-MM-DD HH:MM (a date alone: the end of that day); no run starts after it'),
  maxRuns: z.number().int().min(1).max(1000).optional().describe('Optional most runs'),
};

type CreateInput = {
  kind: 'reminder' | 'task';
  title: string;
  message?: string | undefined;
  prompt?: string | undefined;
  when: z.infer<typeof whenSchema>;
  until?: string | undefined;
  maxRuns?: number | undefined;
};
type UpdateInput = { [K in keyof Omit<CreateInput, 'kind'>]?: CreateInput[K] | undefined } & {
  scheduleId: string;
  status?: 'active' | 'paused' | undefined;
};

/** The object without its undefined fields (zod's optional fields are `T | undefined`). */
function defined<T extends object>(value: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };
}

const ownRun = (scope: TurnScope) => (scope.origin?.kind === 'schedule' ? scope.origin : undefined);

/** The scheduled run this turn began as, also once the user wrote into it. */
const begunAsRun = (scope: TurnScope) => {
  const origin = scope.startedAs ?? scope.origin;
  return origin?.kind === 'schedule' ? origin : undefined;
};

/** The user started this turn and wrote in it: only then may it make or change schedules. */
const fromUser = (scope: TurnScope) =>
  scope.startedBy === 'user' && !scope.startedAs && !scope.origin && scope.userTexts().length > 0;

const NEW_MESSAGE =
  "this turn was started by the host, so its input was not all the user's words. Ask the user to say it again in a new message.";

const json = (value: unknown) => textOutcome(true, JSON.stringify(value));

/** A time as the user reads it: local YYYY-MM-DD HH:MM. */
const stamp = (at: string, zone: string) => `${localDate(new Date(at), zone)} ${localTime(new Date(at), zone)}`;

/** What a schedule has done so far. */
const history = (s: Schedule, zone: string) => ({
  runCount: s.runCount,
  ...(s.maxRuns ? { maxRuns: s.maxRuns } : {}),
  ...(s.lastRunAt ? { lastRunLocal: stamp(s.lastRunAt, zone) } : {}),
  ...(s.lastStatus ? { lastStatus: s.lastStatus } : {}),
  ...(s.lastResult ? { lastResult: s.lastResult } : {}),
});

/** What the model gets for one schedule. */
function view(d: ScheduleToolsDeps, s: Schedule) {
  // A once has no rate (runsPerDay says 0): its cost is its single run.
  const perDay = s.kind === 'task' && s.when.type !== 'once' ? d.describe.runsPerDay(s.when) : undefined;
  return {
    scheduleId: s.id,
    title: s.title,
    kind: s.kind,
    status: s.status,
    conversation: s.conversation,
    when: d.describe.when(s.when, s.zone),
    ends: d.describe.ends(s, s.zone),
    nextRunLocal: s.status === 'active' && s.nextAt ? stamp(s.nextAt, d.zone()) : null,
    ...(perDay !== undefined ? { runsPerDay: perDay } : {}),
    ...(s.kind === 'reminder' ? { message: s.message ?? '' } : { prompt: s.prompt ?? '' }),
    ...history(s, d.zone()),
    cost: s.kind === 'task' && s.when.type === 'once' ? ONCE_COST : SCHEDULE_COST,
  };
}

/** Runs a scheduler call; its own refusals reach the model as they are worded. */
function control<T>(d: ScheduleToolsDeps, call: (scheduler: ScheduleControl) => T): T {
  try {
    return call(d.scheduler());
  } catch (error) {
    if (error instanceof ToolError) throw error;
    const own = d.isScheduleError
      ? d.isScheduleError(error)
      : error instanceof Error && (error.name === 'ScheduleError' || error.constructor.name === 'ScheduleError');
    if (own) throw new ToolError((error as Error).message);
    throw error;
  }
}

/** The schedule the call names: it exists, and a scheduled run may only touch its own. */
function named(d: ScheduleToolsDeps, tool: string, scheduleId: string, scope: TurnScope): Schedule {
  const run = begunAsRun(scope);
  if (run && run.scheduleId !== scheduleId)
    throw new ToolError(`${tool} is refused: a scheduled run may only change its own schedule (${run.scheduleId}).`);
  if (!run && scope.startedAs && scope.startedBy === 'user') throw new ToolError(`${tool} is refused: ${NEW_MESSAGE}`);
  if (!run && !fromUser(scope))
    throw new ToolError(`${tool} is refused: only a turn the user started with their own message changes schedules.`);
  const s = d.scheduler().get(scheduleId);
  if (!s) throw new ToolError(`No schedule has the id ${scheduleId}; schedule_list shows them.`);
  return s;
}

const createTool = (d: ScheduleToolsDeps): HostTool<CreateInput> => ({
  name: 'schedule_create',
  description:
    'Create a reminder or a scheduled task in this conversation; it runs and posts here. kind=reminder posts message at its time without a model turn. kind=task runs prompt as a turn in this conversation at each time; the run sees the previous result to compare with. Returns scheduleId, when, ends, nextRunLocal, runsPerDay and the cost.',
  inputSchema: z.object({ kind: z.enum(['reminder', 'task']), ...fields, when: whenSchema }),
  execute: async (input, { scope }) => {
    if (ownRun(scope))
      throw new ToolError("schedule_create is refused in a scheduled run: only the user's turns create schedules.");
    if (scope.startedAs && scope.startedBy === 'user')
      throw new ToolError(`schedule_create is refused: ${NEW_MESSAGE}`);
    if (!fromUser(scope))
      throw new ToolError(
        'schedule_create is refused: only a turn the user started with their own message creates schedules.',
      );
    const { when, ...rest } = input;
    const s = control(d, scheduler =>
      scheduler.create({ ...defined(rest), when: defined(when) } as ScheduleInput, scope.conversation),
    );
    return json({ created: true, ...view(d, s) });
  },
});

const listTool = (d: ScheduleToolsDeps): HostTool<{ all?: boolean | undefined }> => ({
  name: 'schedule_list',
  description:
    "List the schedules of this conversation (all: true lists every conversation's): scheduleId, title, status, when, ends, next run and last result. Ended ones stay listed for 7 days.",
  inputSchema: z.object({ all: z.boolean().optional() }),
  execute: async ({ all }, { scope }) => {
    const cutoff = (d.now?.() ?? Date.now()) - ENDED_LISTED_MS;
    const schedules = control(d, scheduler => scheduler.list(all ? undefined : scope.conversation)).filter(
      s => s.status === 'active' || s.status === 'paused' || Date.parse(s.updatedAt) >= cutoff,
    );
    return json({ schedules: schedules.map(s => view(d, s)) });
  },
});

const updateTool = (d: ScheduleToolsDeps): HostTool<UpdateInput> => ({
  name: 'schedule_update',
  description:
    'Change a schedule: status paused or active (pause, resume), title, message, prompt, when, until or maxRuns. Returns it as schedule_list shows it.',
  inputSchema: z.object({
    scheduleId: z.string().min(1).max(100),
    status: z.enum(['active', 'paused']).optional(),
    ...fields,
    title: fields.title.optional(),
    when: whenSchema.optional(),
  }),
  execute: async ({ scheduleId, when, ...rest }, { scope }) => {
    named(d, 'schedule_update', scheduleId, scope);
    const patch = { ...defined(rest), ...(when ? { when: defined(when) } : {}) };
    return json({
      updated: true,
      ...view(
        d,
        control(d, scheduler => scheduler.update(scheduleId, patch)),
      ),
    });
  },
});

const cancelTool = (d: ScheduleToolsDeps): HostTool<{ scheduleId: string }> => ({
  name: 'schedule_cancel',
  description: 'Cancel a schedule: it does not run again.',
  inputSchema: z.object({ scheduleId: z.string().min(1).max(100) }),
  execute: async ({ scheduleId }, { scope }) => {
    named(d, 'schedule_cancel', scheduleId, scope);
    return json({
      cancelled: true,
      ...view(
        d,
        control(d, scheduler => scheduler.cancel(scheduleId)),
      ),
    });
  },
});

const reportTool = (d: ScheduleToolsDeps): HostTool<{ status: ReportStatus; summary?: string | undefined }> => ({
  name: 'run_report',
  description:
    "Only in a scheduled task's run: set its status. done (the default when not called), no_change (nothing new: the run is not kept in this conversation's history, only in its run records), needs_user or blocked. summary: one line for the run records, such as the value you checked.",
  inputSchema: z.object({
    status: z.enum(['done', 'no_change', 'needs_user', 'blocked']),
    summary: z.string().min(1).max(1000).optional(),
  }),
  execute: async ({ status, summary }, { scope }) => {
    const run = ownRun(scope);
    if (!run) throw new ToolError("run_report is only for a scheduled task's run, and this turn is not one.");
    const error = d.runs.report(scope.turnId, status, summary, run.runId);
    if (error) throw new ToolError(error);
    return json({
      reported: status,
      ...(status === 'no_change'
        ? { note: "This run will not be kept in the conversation's history, only in its run records." }
        : {}),
    });
  },
});

export const scheduleTools = (d: ScheduleToolsDeps): HostTool[] => [
  createTool(d),
  listTool(d),
  updateTool(d),
  cancelTool(d),
  reportTool(d),
];
