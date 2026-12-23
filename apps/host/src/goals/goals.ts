// Goals (packages/protocol goals.ts): something the user pursues over time. The agent sets one up in chat
// with the user (goal_create), links the scheduled tasks that track it (goal_link) and writes its progress
// (goal_update); every run of a linked task adds itself to the goal's timeline. The user pauses, resumes, completes or
// drops a goal on the Goals page, and its tasks follow: pausing pauses the active ones (and only those come back on
// resume), done and dropped cancel them. A goal also keeps its side chats (the topic it was set in, and those
// goal_link adds): the page lists them with their status, and a turn that one of them finished while the user was away
// adds itself to the timeline (topicReport). The agent's progress may carry a checklist of steps; a change to the
// title or the description is an `edit` on the timeline.
//
// <stateDir>/goals.json holds them, written whole and atomically (0600), like provider.json; a file that does not
// read is set aside, not overwritten. The host checks every limit here: at most MAX_LIVE_GOALS goals not ended, text
// clipped, a timeline of MAX_TIMELINE entries (the first, `created`, always kept), and a task linked to one goal only.
import { randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  GOAL_CATEGORIES,
  type GoalCategory,
  type GoalDescription,
  type GoalDetail,
  type GoalEvent,
  type GoalProgress,
  type GoalStatus,
  type GoalSummary,
  type GoalThread,
  isMain,
  type RunStatus,
  type Topic,
} from '@mose/protocol';
import type { Schedule } from '../schedules/types.ts';

export const MAX_LIVE_GOALS = 30;
const MAX_ENDED = 100;
export const MAX_TIMELINE = 100;
const LIMITS = { title: 60, what: 2000, field: 1000, progress: 200, note: 300, step: 200 } as const;
/** The most steps a progress checklist keeps, and side chats a goal links. */
export const MAX_CHECKLIST = 20;
export const MAX_GOAL_THREADS = 10;

export interface GoalRecord {
  id: string;
  title: string;
  category: GoalCategory;
  status: GoalStatus;
  description: GoalDescription;
  progress?: GoalProgress;
  scheduleIds: string[];
  /** The side chats (topic ids) it keeps, oldest first. */
  threadIds?: string[];
  /** Where it was set (main or a topic). */
  conversation: string;
  createdAt: string;
  updatedAt: string;
  /** Oldest first. */
  timeline: GoalEvent[];
  /** The tasks this goal's pause paused: resuming it resumes these. */
  pausedSchedules?: string[];
}

/** A refusal the model or the page reads (a limit, an unknown id): its message is the reason. */
export class GoalError extends Error {}

/** What goals need of the scheduler. */
export interface GoalSchedules {
  get(id: string): Schedule | undefined;
  update(id: string, patch: { status: 'active' | 'paused' }): Schedule;
  cancel(id: string): Schedule;
}

/** A goal's side chat as the drawer has it (chat.topics): its title and status, as the side chat list shows them
 * (GoalThreadSchema); undefined for one that no longer exists. */
function topicOf(topics: readonly Topic[], conversation: string): Omit<GoalThread, 'conversation'> | undefined {
  const topic = topics.find(each => each.id === conversation);
  if (!topic) return undefined;
  const status =
    topic.status ?? (topic.archived ? 'archived' : topic.waiting ? 'needs_user' : topic.busy ? 'running' : 'idle');
  return { title: topic.title, status };
}

export interface GoalsDeps {
  /** <stateDir>/goals.json. */
  file: string;
  schedules(): GoalSchedules;
  /** The side chats (chat.topics); without it a goal links none. */
  topics?(): readonly Topic[];
  /** A goal changed: the pages get the list again. */
  changed(): void;
  log(line: string): void;
  now?(): number;
}

/** A description as the tools pass it: any field may be absent or undefined. */
export type DescriptionInput = { [K in keyof GoalDescription]?: string | undefined };

export interface GoalInput {
  title: string;
  category: GoalCategory;
  description: DescriptionInput & { what: string };
}

export interface GoalPatch {
  title?: string | undefined;
  description?: DescriptionInput | undefined;
  progress?: string | undefined;
  percent?: number | undefined;
  checklist?: readonly { text: string; done: boolean }[] | undefined;
  note?: string | undefined;
}

const DESCRIPTION_KEYS = ['what', 'why', 'success', 'constraints', 'tracking'] as const;

const clip = (text: string, max: number) => {
  const line = text.replace(/\s+/gu, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};
/** Paragraphs kept, other whitespace folded; at most `max` characters. */
const clipText = (text: string, max: number) => {
  const value = text
    .split(/\n{2,}/u)
    .map(part => part.replace(/\s+/gu, ' ').trim())
    .filter(Boolean)
    .join('\n\n');
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
};
const live = (goal: GoalRecord) => goal.status === 'active' || goal.status === 'paused';

function cleanDescription(description: DescriptionInput, base?: GoalDescription): GoalDescription {
  const next: GoalDescription = { ...(base ?? { what: '' }) };
  for (const key of ['what', 'why', 'success', 'constraints', 'tracking'] as const) {
    const value = description[key];
    if (value === undefined) continue;
    const text = clipText(value, key === 'what' ? LIMITS.what : LIMITS.field);
    if (key === 'what') next.what = text;
    else if (text) next[key] = text;
    else delete next[key];
  }
  if (!next.what) throw new GoalError('A goal needs `what`: the outcome the user wants.');
  return next;
}

/** A record read back from goals.json, or undefined when it does not hold. */
function readGoal(value: unknown): GoalRecord | undefined {
  const goal = value as Partial<GoalRecord> | null;
  if (!goal || typeof goal.id !== 'string' || typeof goal.title !== 'string') return undefined;
  if (!GOAL_CATEGORIES.includes(goal.category as GoalCategory)) return undefined;
  if (!['active', 'paused', 'done', 'dropped'].includes(goal.status as string)) return undefined;
  if (typeof goal.description?.what !== 'string' || typeof goal.conversation !== 'string') return undefined;
  return {
    ...(goal as GoalRecord),
    scheduleIds: Array.isArray(goal.scheduleIds) ? goal.scheduleIds.filter(id => typeof id === 'string') : [],
    timeline: Array.isArray(goal.timeline)
      ? goal.timeline.filter(event => typeof event?.at === 'string' && typeof event.text === 'string')
      : [],
    ...(Array.isArray(goal.threadIds) ? { threadIds: goal.threadIds.filter(id => typeof id === 'string') } : {}),
  };
}

export class Goals {
  readonly #d: GoalsDeps;
  #goals: GoalRecord[];

  constructor(deps: GoalsDeps) {
    this.#d = deps;
    this.#goals = this.#load();
  }

  /** Live goals first, then ended ones; each group newest change first. */
  list(): GoalSummary[] {
    return [...this.#goals]
      .sort((a, b) => Number(live(b)) - Number(live(a)) || b.updatedAt.localeCompare(a.updatedAt))
      .map(goal => this.#summary(goal));
  }

  detail(id: string): GoalDetail {
    const goal = this.#find(id);
    const threads = (goal.threadIds ?? []).flatMap(conversation => {
      const topic = this.#topic(conversation);
      return topic ? [{ conversation, ...topic }] : [];
    });
    return {
      ...this.#summary(goal),
      description: goal.description,
      timeline: [...goal.timeline].reverse(),
      ...(goal.progress ? { progress: structuredClone(goal.progress) } : {}),
      threads,
    };
  }

  get(id: string): GoalRecord | undefined {
    return this.#goals.find(goal => goal.id === id);
  }

  /** The scheduled tasks that track a goal, as the scheduler has them now (a task gone since is left out). */
  tracking(id: string): Schedule[] {
    const schedules = this.#d.schedules();
    return this.#find(id).scheduleIds.flatMap(scheduleId => schedules.get(scheduleId) ?? []);
  }

  create(input: GoalInput, conversation: string): GoalRecord {
    if (this.#goals.filter(live).length >= MAX_LIVE_GOALS)
      throw new GoalError(`There are already ${MAX_LIVE_GOALS} goals in progress: complete or drop one first.`);
    const title = clip(input.title, LIMITS.title);
    if (!title) throw new GoalError('A goal needs a short title.');
    const at = this.#iso();
    const goal: GoalRecord = {
      id: `goal_${randomBytes(6).toString('hex')}`,
      title,
      category: input.category,
      status: 'active',
      description: cleanDescription(input.description),
      scheduleIds: [],
      // Set in a side chat: that side chat is its first.
      ...(!isMain(conversation) && this.#topic(conversation) ? { threadIds: [conversation] } : {}),
      conversation,
      createdAt: at,
      updatedAt: at,
      timeline: [{ at, kind: 'created', text: `Goal set: ${title}` }],
    };
    this.#goals.push(goal);
    this.#save();
    return goal;
  }

  update(id: string, patch: GoalPatch): GoalRecord {
    const goal = this.#find(id);
    const at = this.#iso();
    const edited: string[] = [];
    if (patch.title !== undefined) {
      const title = clip(patch.title, LIMITS.title);
      if (!title) throw new GoalError('The title cannot be empty.');
      if (title !== goal.title) edited.push('title');
      goal.title = title;
    }
    if (patch.description) {
      const description = cleanDescription(patch.description, goal.description);
      for (const key of DESCRIPTION_KEYS) if (description[key] !== goal.description[key]) edited.push(key);
      goal.description = description;
    }
    if (edited.length) this.#event(goal, { at, kind: 'edit', text: `Updated ${edited.join(', ')}` });
    this.#progress(goal, patch, at);
    const note = patch.note === undefined ? '' : clip(patch.note, LIMITS.note);
    if (note) this.#event(goal, { at, kind: 'note', text: note });
    goal.updatedAt = at;
    this.#save();
    return goal;
  }

  /** New progress (a line, a percent, a checklist: what is not given stays), and its timeline entry. */
  #progress(goal: GoalRecord, patch: GoalPatch, at: string) {
    const progress = patch.progress === undefined ? '' : clip(patch.progress, LIMITS.progress);
    const checklist = patch.checklist?.slice(0, MAX_CHECKLIST).flatMap(step => {
      const text = clip(step.text, LIMITS.step);
      return text ? [{ text, done: step.done }] : [];
    });
    if (!progress && patch.percent === undefined && !checklist) return;
    const percent = patch.percent === undefined ? goal.progress?.percent : Math.round(patch.percent);
    const steps = checklist ?? goal.progress?.checklist;
    const done = steps?.length ? `${steps.filter(step => step.done).length} of ${steps.length} steps done` : '';
    const text = progress || goal.progress?.text || (percent === undefined ? done : `${percent}%`);
    goal.progress = {
      text,
      ...(percent === undefined ? {} : { percent }),
      ...(steps?.length ? { checklist: steps } : {}),
      at,
    };
    this.#event(goal, { at, kind: 'progress', text: percent === undefined ? text : `${text} (${percent}%)` });
  }

  /** A status change by the user (the page) or the agent; the linked tasks follow it. */
  setStatus(id: string, status: GoalStatus, by: 'user' | 'agent'): GoalRecord {
    const goal = this.#find(id);
    if (goal.status === status) return goal;
    const at = this.#iso();
    const schedules = this.#d.schedules();
    const touched: string[] = [];
    const each = (ids: readonly string[], act: (s: Schedule) => boolean) => {
      for (const scheduleId of ids) {
        const s = schedules.get(scheduleId);
        try {
          if (s && act(s)) touched.push(s.title);
        } catch (error) {
          this.#d.log(`[goals] ${scheduleId}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    };
    if (status === 'paused') {
      const paused: string[] = [];
      each(goal.scheduleIds, s => {
        if (s.status !== 'active') return false;
        schedules.update(s.id, { status: 'paused' });
        paused.push(s.id);
        return true;
      });
      goal.pausedSchedules = paused;
    } else if (status === 'active') {
      each(
        goal.pausedSchedules ?? [],
        s => s.status === 'paused' && Boolean(schedules.update(s.id, { status: 'active' })),
      );
      delete goal.pausedSchedules;
    } else {
      each(goal.scheduleIds, s => (s.status === 'active' || s.status === 'paused') && Boolean(schedules.cancel(s.id)));
      delete goal.pausedSchedules;
    }
    const word = { active: 'Resumed', paused: 'Paused', done: 'Completed', dropped: 'Dropped' }[status];
    const tasks = touched.length ? `; tasks: ${touched.join(', ')}` : '';
    goal.status = status;
    goal.updatedAt = at;
    this.#event(goal, { at, kind: 'status', text: `${word} by ${by === 'user' ? 'you' : 'the agent'}${tasks}` });
    this.#save();
    return goal;
  }

  /** A scheduled task now tracks this goal (and no other). */
  link(goalId: string, scheduleId: string): GoalRecord {
    const goal = this.#find(goalId);
    const s = this.#d.schedules().get(scheduleId);
    if (!s) throw new GoalError(`No schedule ${scheduleId}.`);
    if (goal.scheduleIds.includes(scheduleId)) return goal;
    const at = this.#iso();
    for (const other of this.#goals)
      if (other !== goal && other.scheduleIds.includes(scheduleId)) {
        other.scheduleIds = other.scheduleIds.filter(id => id !== scheduleId);
        other.updatedAt = at;
      }
    goal.scheduleIds.push(scheduleId);
    goal.updatedAt = at;
    this.#event(goal, { at, kind: 'link', text: `Tracked by “${s.title}”`, scheduleId });
    this.#save();
    return goal;
  }

  /** A side chat (a topic) now belongs to this goal too; at most MAX_GOAL_THREADS. */
  linkTopic(goalId: string, conversation: string): GoalRecord {
    const goal = this.#find(goalId);
    const topic = isMain(conversation) ? undefined : this.#topic(conversation);
    if (!topic) throw new GoalError('Only a side chat can be linked to a goal.');
    const threads = goal.threadIds ?? [];
    if (threads.includes(conversation)) return goal;
    if (threads.length >= MAX_GOAL_THREADS) throw new GoalError(`A goal keeps at most ${MAX_GOAL_THREADS} side chats.`);
    const at = this.#iso();
    goal.threadIds = [...threads, conversation];
    goal.updatedAt = at;
    this.#event(goal, { at, kind: 'link', text: `Linked side chat “${topic.title}”`, conversation });
    this.#save();
    return goal;
  }

  /**
   * A side chat's turn ended, with its Activity row (review/feed.ts): one that waits for the review (the user has not
   * seen it) puts its answer on the timeline of every live goal that keeps the side chat.
   */
  topicReport(conversation: string, row: { review?: string | undefined; summary: string } | undefined): void {
    if (row?.review !== 'pending') return;
    const goals = this.#goals.filter(goal => live(goal) && goal.threadIds?.includes(conversation));
    const topic = this.#topic(conversation);
    const line = clip(row.summary, LIMITS.note);
    if (!goals.length || !topic || !line) return;
    const at = this.#iso();
    for (const goal of goals) {
      this.#event(goal, { at, kind: 'thread', text: `${topic.title}: ${line}`, conversation, status: 'done' });
      goal.updatedAt = at;
    }
    this.#save();
  }

  /** A run of a scheduled task ended: the goal it tracks records it. A skipped run never ran and is left out. */
  runEnded(scheduleId: string, status: RunStatus, result: string | undefined): void {
    if (status === 'skipped') return;
    const goal = this.#goals.find(each => each.scheduleIds.includes(scheduleId));
    const s = this.#d.schedules().get(scheduleId);
    if (!goal || !s) return;
    const at = this.#iso();
    const line = result ? clip(result, LIMITS.note) : '';
    this.#event(goal, { at, kind: 'run', text: line ? `${s.title}: ${line}` : s.title, scheduleId, status });
    goal.updatedAt = at;
    this.#save();
  }

  #summary(goal: GoalRecord): GoalSummary {
    const latest = goal.progress ?? goal.timeline.at(-1);
    return {
      id: goal.id,
      title: goal.title,
      category: goal.category,
      status: goal.status,
      ...(latest ? { latest: latest.text, latestAt: latest.at } : {}),
      ...(goal.progress?.percent === undefined ? {} : { percent: goal.progress.percent }),
      scheduleIds: goal.scheduleIds.filter(id => this.#d.schedules().get(id) !== undefined),
      conversation: goal.conversation,
      createdAt: goal.createdAt,
      updatedAt: goal.updatedAt,
    };
  }

  #topic(conversation: string) {
    return this.#d.topics ? topicOf(this.#d.topics(), conversation) : undefined;
  }

  #find(id: string): GoalRecord {
    const goal = this.get(id);
    if (!goal) throw new GoalError(`No goal ${id}.`);
    return goal;
  }

  #event(goal: GoalRecord, event: GoalEvent) {
    goal.timeline.push(event);
    if (goal.timeline.length > MAX_TIMELINE) goal.timeline.splice(1, goal.timeline.length - MAX_TIMELINE);
  }

  #iso(): string {
    return new Date(this.#d.now?.() ?? Date.now()).toISOString();
  }

  #load(): GoalRecord[] {
    const { file, log } = this.#d;
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') log('[goals] goals.json could not be read');
      return [];
    }
    try {
      const value = JSON.parse(text) as { goals?: unknown };
      if (!Array.isArray(value.goals)) throw new Error('no goals');
      return value.goals.map(readGoal).filter((goal): goal is GoalRecord => goal !== undefined);
    } catch {
      const aside = `${file}.unreadable-${Date.now()}`;
      try {
        copyFileSync(file, aside);
      } catch {
        // Start empty all the same.
      }
      log(`[goals] goals.json did not read; set aside as ${aside}`);
      return [];
    }
  }

  /** Writes the file (the oldest ended goals beyond MAX_ENDED go), then tells the pages. */
  #save() {
    const ended = this.#goals.filter(goal => !live(goal)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const dropped = new Set(ended.slice(MAX_ENDED));
    if (dropped.size) this.#goals = this.#goals.filter(goal => !dropped.has(goal));
    const { file } = this.#d;
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${process.pid}.tmp`;
    try {
      writeFileSync(temporary, `${JSON.stringify({ version: 1, goals: this.#goals }, null, 2)}\n`, { mode: 0o600 });
      renameSync(temporary, file);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
    try {
      chmodSync(file, 0o600);
    } catch {
      // NTFS uses the profile ACL.
    }
    this.#d.changed();
  }
}
