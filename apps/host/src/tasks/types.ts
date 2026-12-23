// A delegated task: work the chat agent hands to a worker agent of some kind (the
// browser agent now, a phone agent later), as a record that outlives one tool call. It has an id the chat agent can
// continue it by, a status, and the worker's own compacted history (history.ts), stored with the conversation.
import type { ModelMessage } from 'ai';

/** The worker kinds. Only the browser agent exists now. */
export type TaskKind = 'browser';

/**
 * running: a run is under way. paused: it stopped at a step boundary (a new user message, Stop, the step cap) and can
 * go on. waiting_user: something only the user can do blocks it (a sign-in, a CAPTCHA, a takeover). done / failed:
 * its last run ended on its own or on an error; a follow-up may still continue it. cancelled: ended before it was
 * done (a newer task, the idle TTL).
 */
export type TaskStatus = 'running' | 'paused' | 'waiting_user' | 'done' | 'failed' | 'cancelled';

/** The worker's history: older steps folded into a short note, the newest steps kept verbatim (slimmed). */
export interface TaskHistory {
  note: string;
  /** Each entry is one step's messages (an assistant message and its tool results), or one continuation message. */
  steps: ModelMessage[][];
}

/** Why a task can no longer be continued. */
export type TaskClosed = { at: string; why: 'new_task' | 'idle' };

export interface DelegatedTask {
  id: string;
  conversation: string;
  kind: TaskKind;
  /** The goal as the worker first read it. */
  goal: string;
  /** What each continuation added to the goal, oldest first. */
  addenda: string[];
  status: TaskStatus;
  createdAt: string;
  /** Last activity: the start, each step, the end of a run. The idle TTL counts from it. */
  updatedAt: string;
  /** Set once the task ended for good; its history is dropped then. */
  closed?: TaskClosed;
  history: TaskHistory;
  /** Facts the worker kind keeps between runs (the browser: the page it ended on). */
  state: Record<string, string>;
}

/** Where tasks are stored: the transcript (tasks/task-table.ts), so a host restart can still continue them. */
export interface TaskRepo {
  saveTask(task: DelegatedTask): void;
  task(id: string): DelegatedTask | undefined;
  /** The conversation's tasks that are not closed, oldest first. */
  openTasks(conversation: string): DelegatedTask[];
  /** Tasks stored as running (a host that stopped mid-run leaves them so). */
  runningTasks(): DelegatedTask[];
  /** Deletes closed tasks last active before `before` (ISO time). */
  pruneClosed(before: string): void;
}
