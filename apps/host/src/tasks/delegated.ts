// The delegated tasks' lifecycle, for every worker kind: a new task ends the conversation's older open ones, a task
// is continued by its id, each run's steps go into its compacted history as they finish, and an idle TTL ends a task
// as a backstop. Everything is stored as it changes (TaskRepo), so a restarted host can still continue a task; one
// left running by a host that stopped is paused on start.
import { randomBytes } from 'node:crypto';
import type { ModelMessage } from 'ai';
import { addStep, emptyHistory } from './history.ts';
import type { DelegatedTask, TaskClosed, TaskKind, TaskRepo, TaskStatus } from './types.ts';

/** A task with no activity for this long ends when it is next looked at. */
export const TASK_IDLE_TTL_MS = 60 * 60_000;
/** Closed tasks are deleted this long after their last activity. */
const PRUNE_AFTER_MS = 7 * 24 * 60 * 60_000;

export interface DelegatedTasksOptions {
  repo: TaskRepo;
  idleTtlMs?: number;
  now?: () => number;
  newId?: () => string;
}

export type Continuable = { task: DelegatedTask } | { refused: string };

export class DelegatedTasks {
  readonly #repo: TaskRepo;
  readonly #ttl: number;
  readonly #now: () => number;
  readonly #newId: () => string;
  /** Tasks with a run under way in this host. */
  readonly #running = new Set<string>();

  constructor(options: DelegatedTasksOptions) {
    this.#repo = options.repo;
    this.#ttl = options.idleTtlMs ?? TASK_IDLE_TTL_MS;
    this.#now = options.now ?? Date.now;
    this.#newId = options.newId ?? (() => `task-${randomBytes(4).toString('hex')}`);
    // A run the host stopped in the middle of ended at its last stored step: it can go on from there.
    for (const task of this.#repo.runningTasks()) this.#save({ ...task, status: 'paused' }, false);
  }

  get(id: string): DelegatedTask | undefined {
    return this.#repo.task(id);
  }

  /** A new task (not running yet); the conversation's other open tasks of that kind end. */
  start(conversation: string, kind: TaskKind, goal: string): DelegatedTask {
    this.#repo.pruneClosed(this.#iso(-PRUNE_AFTER_MS));
    for (const open of this.#repo.openTasks(conversation)) if (open.kind === kind) this.#close(open, 'new_task');
    const at = this.#iso();
    const task: DelegatedTask = {
      id: this.#newId(),
      conversation,
      kind,
      goal,
      addenda: [],
      status: 'paused',
      createdAt: at,
      updatedAt: at,
      history: emptyHistory(),
      state: {},
    };
    this.#repo.saveTask(task);
    return task;
  }

  /** The task `id` if this conversation can continue it with a worker of `kind`, else why not (for the model). */
  continuable(conversation: string, kind: TaskKind, id: string): Continuable {
    const found = this.#repo.task(id.trim());
    if (!found || found.conversation !== conversation || found.kind !== kind)
      return { refused: `There is no task ${id} in this conversation. Start a new one without continue.` };
    const task = this.#expired(found) ? this.#close(found, 'idle') : found;
    if (task.closed?.why === 'new_task')
      return { refused: `Task ${id} ended when a newer task started. Start a new one without continue.` };
    if (task.closed)
      return {
        refused: `Task ${id} ended after ${Math.round(this.#ttl / 60_000)} minutes without activity. Start a new one without continue.`,
      };
    if (this.#running.has(task.id)) return { refused: `Task ${id} is already running.` };
    return { task };
  }

  /** A run begins; `addendum`: what a continuation adds to the goal (it also joins the history, in its place). */
  begin(task: DelegatedTask, addendum?: string): DelegatedTask {
    this.#running.add(task.id);
    if (addendum === undefined) return this.#save({ ...task, status: 'running' });
    const handedBack =
      task.status === 'waiting_user' ? 'The user has done what was needed and handed control back. ' : '';
    const message: ModelMessage = {
      role: 'user',
      content: [{ type: 'text', text: `${handedBack}Continue this task. Added to the goal: ${addendum}` }],
    };
    return this.#save({
      ...task,
      status: 'running',
      addenda: [...task.addenda, addendum],
      history: addStep(task.history, [message]),
    });
  }

  /** A finished step's messages join the history. */
  step(task: DelegatedTask, messages: readonly ModelMessage[]): DelegatedTask {
    return this.#save({ ...task, history: addStep(task.history, messages) });
  }

  /** The run ended with this status; `state`: the kind's facts to keep. */
  end(task: DelegatedTask, status: Exclude<TaskStatus, 'running'>, state = task.state): DelegatedTask {
    this.#running.delete(task.id);
    return this.#save({ ...task, status, state });
  }

  #expired(task: DelegatedTask): boolean {
    return !task.closed && !this.#running.has(task.id) && this.#now() - Date.parse(task.updatedAt) > this.#ttl;
  }

  /** Ends the task for good: one not done or failed is cancelled, and its history is dropped. */
  #close(task: DelegatedTask, why: TaskClosed['why']): DelegatedTask {
    const status: TaskStatus = task.status === 'done' || task.status === 'failed' ? task.status : 'cancelled';
    const closed: DelegatedTask = { ...task, status, closed: { at: this.#iso(), why }, history: emptyHistory() };
    this.#repo.saveTask(closed);
    return closed;
  }

  #save(task: DelegatedTask, touch = true): DelegatedTask {
    const saved = touch ? { ...task, updatedAt: this.#iso() } : task;
    this.#repo.saveTask(saved);
    return saved;
  }

  #iso(offset = 0): string {
    return new Date(this.#now() + offset).toISOString();
  }
}
