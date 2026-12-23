// The Goals page's wording and grouping. Pure; the page is components/goals-page/, the rules are the host's
// (apps/host/src/goals/goals.ts).
import { GOAL_CATEGORIES, type GoalCategory, type GoalEvent, type GoalStatus, type GoalSummary } from '@mose/protocol';
import { whenLabel } from '@/lib/chat/schedule.ts';
import { t } from './i18n.ts';

export { GOAL_CATEGORIES };

export const goalCategoryLabel = (category: GoalCategory): string =>
  ({
    health: t('Health'),
    relationships: t('Relationships'),
    finance: t('Finance'),
    career: t('Career'),
    interests: t('Interests'),
    productivity: t('Productivity'),
    other: t('Other'),
  })[category];

export const goalStatusLabel = (status: GoalStatus): string =>
  ({ active: t('In progress'), paused: t('Paused'), done: t('Completed'), dropped: t('Dropped') })[status];

const ORDER: readonly GoalStatus[] = ['active', 'paused', 'done', 'dropped'];

/** Groups that have goals, in progress first; within one the host's order (newest change first). */
export function groupGoals(goals: readonly GoalSummary[]): { status: GoalStatus; goals: GoalSummary[] }[] {
  return ORDER.map(status => ({ status, goals: goals.filter(goal => goal.status === status) })).filter(
    group => group.goals.length > 0,
  );
}

/** What the composer starts with when the user picks a category under New goal. */
export const goalPrompt = (category: GoalCategory): string =>
  category === 'other'
    ? t('I want to set a goal: ')
    : t('I want to set a goal about {category}: ', { category: goalCategoryLabel(category) });

/** The muted line under a goal's title: its category, its tasks, the next check while it is in progress, a percent. */
export function goalMeta(goal: GoalSummary, nextAt: string | undefined, zone?: string, now = Date.now()): string {
  const parts = [goalCategoryLabel(goal.category)];
  const tasks = goal.scheduleIds.length;
  if (tasks) parts.push(t(tasks === 1 ? '{count} task' : '{count} tasks', { count: tasks }));
  if (goal.status === 'active' && nextAt) parts.push(t('Next check {time}', { time: whenLabel(nextAt, zone, now) }));
  if (goal.percent !== undefined) parts.push(`${goal.percent}%`);
  return parts.join(' · ');
}

/** A status button on a goal: the status it sets, its label, and for one that stops the tasks the question first. */
export interface StatusAction {
  status: GoalStatus;
  label: string;
  confirm?: string;
}

export function statusActions(status: GoalStatus): StatusAction[] {
  const end: StatusAction[] = [
    { status: 'done', label: t('Mark complete'), confirm: t('Mark this goal complete? Its scheduled tasks stop.') },
    { status: 'dropped', label: t('Drop'), confirm: t('Drop this goal? Its scheduled tasks stop.') },
  ];
  if (status === 'active') return [{ status: 'paused', label: t('Pause') }, ...end];
  if (status === 'paused') return [{ status: 'active', label: t('Resume') }, ...end];
  return [{ status: 'active', label: t('Restart') }];
}

export const eventLabel = (kind: GoalEvent['kind']): string =>
  ({
    created: t('Created'),
    progress: t('Progress'),
    note: t('Note'),
    status: t('Status'),
    run: t('Task run'),
    link: t('Linked'),
    thread: t('Side chat'),
    edit: t('Edited'),
  })[kind];
