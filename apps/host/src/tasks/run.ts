// One run of a delegated task, for any worker kind: the worker's nested agent loop (chat/turn-runner.ts) inside the
// tool call that delegated it, resumed from the task's history. Its calls run in the turn's own scope, so the
// worker's resource (the browser lease, its needs-user wait) works as when the chat agent calls the tools, and its
// step cards show under the delegating call's card. It stops at a step boundary when the turn is stopped, when a new
// user message waits (the chat agent reads it first) and when its resource waits for the user, and each of these
// leaves the task paused or waiting, its finished steps kept, so a continuation picks up where it stopped.
import type { LanguageModel } from 'ai';
import { createSteering, runTurn, type TurnResult } from '../chat/turn-runner.ts';
import type { TokenUse } from '../model/usage.ts';
import type { HostTool, StepCards, ToolOutcome, TurnScope } from '../tools/host-tool.ts';
import { toolSet } from '../tools/wrapper.ts';
import type { DelegatedTasks } from './delegated.ts';
import { runMessages } from './history.ts';
import type { DelegatedTask, TaskKind, TaskStatus } from './types.ts';

/** A worker kind: its model, instructions and tools, and the exclusive resource it holds. */
export interface Worker {
  kind: TaskKind;
  model: LanguageModel;
  instructions: string;
  tools: readonly HostTool[];
  contextBudget: number;
  maxSteps: number;
  /** Rides on the run's last step, which may not call tools. */
  lastStepNote: string;
  /** The worker's resource waits for the user in this conversation (the browser: its needs-user wait). */
  waitingFor(conversation: string): { text: string } | undefined;
  /** A tool call finished: the kind updates the facts it keeps between runs (the browser: the page it is on). */
  noteOutcome?(outcome: ToolOutcome, state: Record<string, string>): void;
  /** Tools the kind adds for one run, over the task's state (the browser: recording findings, filing its report). */
  runTools?(state: Record<string, string>): HostTool[];
  /** The worker said it is done (the browser: it filed its report): the run ends after this step. */
  finished?(): boolean;
  /** A model call finished, with its tokens (counted with the turn). */
  modelUsed?(turnId: string, usage: TokenUse): void;
}

/** How a run ended; undefined when it ended on its own. */
export type RunEnding =
  | { kind: 'waiting'; text: string }
  | { kind: 'failed'; detail: string }
  | { kind: 'held' | 'stopped' | 'limit' }
  | undefined;

export interface RunResult {
  task: DelegatedTask;
  /** The worker's last message. */
  report: string;
  ending: RunEnding;
}

/** What the chat agent asks: a new task with its goal, or a continuation of one by id with what it adds. */
export type Delegation = { goal: string } | { continue: string; addendum: string };

/** The task status a run's ending leaves. */
export function statusAfter(ending: RunEnding): Exclude<TaskStatus, 'running'> {
  switch (ending?.kind) {
    case 'waiting':
      return 'waiting_user';
    case 'failed':
      return 'failed';
    case 'held':
    case 'stopped':
    case 'limit':
      return 'paused';
    default:
      return 'done';
  }
}

/** The nested calls' cards, with ids under the delegating call's, so they never meet the chat agent's own. */
function nestedCards(cards: StepCards, parent: string): StepCards {
  const id = (callId: string) => `${parent}.${callId}`;
  return {
    start: (callId, tool, input) => cards.start(id(callId), tool, input),
    finish: (callId, tool, outcome) => cards.finish(id(callId), tool, outcome),
    ...(cards.request ? { request: cards.request.bind(cards) } : {}),
  };
}

/**
 * Why the run ended, read in this order: Stop, the resource's wait, a new user message (unless the worker had already
 * said it was done), an error, the step cap.
 */
function endingOf(
  turn: TurnScope,
  wait: { text: string } | undefined,
  result: TurnResult,
  hitCap: boolean,
  finished: boolean,
): RunEnding {
  if (turn.signal.aborted) return { kind: 'stopped' };
  if (wait) return { kind: 'waiting', text: wait.text };
  if (turn.heldByUserMessage() && !finished) return { kind: 'held' };
  if (result.outcome === 'failed') return { kind: 'failed', detail: result.detail ?? 'unknown error' };
  return hitCap ? { kind: 'limit' } : undefined;
}

/**
 * Starts or continues a task and runs it until it ends or pauses. Refused (with a reason for the model) when the
 * task cannot be continued. A wait for the user that is still on ends the run before any model call.
 */
export async function delegate(
  tasks: DelegatedTasks,
  worker: Worker,
  request: Delegation,
  callId: string,
  turn: TurnScope,
): Promise<RunResult | { refused: string }> {
  let task: DelegatedTask;
  if ('continue' in request) {
    const found = tasks.continuable(turn.conversation, worker.kind, request.continue);
    if ('refused' in found) return found;
    task = found.task;
  } else task = tasks.start(turn.conversation, worker.kind, request.goal);
  const wait = worker.waitingFor(turn.conversation);
  if (wait) {
    const ending: RunEnding = { kind: 'waiting', text: wait.text };
    return { task: tasks.end(task, statusAfter(ending)), report: '', ending };
  }
  return runWorker(
    tasks,
    worker,
    tasks.begin(task, 'continue' in request ? request.addendum : undefined),
    callId,
    turn,
  );
}

async function runWorker(
  tasks: DelegatedTasks,
  worker: Worker,
  started: DelegatedTask,
  callId: string,
  turn: TurnScope,
): Promise<RunResult> {
  let task = started;
  const state = { ...task.state };
  // The turn's own scope (its getters read the turn live), with the nested cards.
  const scope = Object.create(turn, { cards: { value: nestedCards(turn.cards, callId) } }) as TurnScope;
  const tools = [...worker.tools, ...(worker.runTools?.(state) ?? [])].map(
    (tool): HostTool => ({
      ...tool,
      execute: async (args, call) => {
        const outcome = await tool.execute(args, call);
        worker.noteOutcome?.(outcome, state);
        return outcome;
      },
    }),
  );
  const waiting = () => worker.waitingFor(turn.conversation);
  let said = '';
  let report = '';
  let steps = 0;
  let result: TurnResult;
  try {
    result = await runTurn({
      model: worker.model,
      instructions: worker.instructions,
      tools: toolSet(tools, scope),
      messages: runMessages(task),
      contextBudget: worker.contextBudget,
      signal: turn.signal,
      steering: createSteering(),
      activeTools: () => undefined,
      maxSteps: worker.maxSteps,
      stop: () => worker.finished?.() === true || waiting() !== undefined || turn.heldByUserMessage(),
      lastStepNote: worker.lastStepNote,
      events: {
        stepStarted: () => {
          said = '';
        },
        textDelta: delta => {
          said += delta;
        },
        textEnd: () => {},
        stepEnded: ({ usage }) => {
          steps++;
          if (said.trim()) report = said;
          if (usage) worker.modelUsed?.(turn.turnId, usage);
        },
        steered: () => {},
        toolRejected: (rejected, tool, message) => {
          scope.cards.start(rejected, tool, undefined);
          scope.cards.finish(rejected, tool, { success: false, status: 'error', text: message });
        },
        persist: messages => {
          task = tasks.step(task, messages);
        },
      },
    });
  } catch (error) {
    result = { outcome: 'failed', detail: error instanceof Error ? error.message : String(error) };
  }
  const finished = worker.finished?.() === true;
  const ending = endingOf(turn, waiting(), result, steps >= worker.maxSteps && !finished, finished);
  return { task: tasks.end(task, statusAfter(ending), state), report: report || said, ending };
}
