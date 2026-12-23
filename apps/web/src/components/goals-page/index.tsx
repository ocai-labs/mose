// Goals: what the user pursues over time, grouped by status (in progress first), New goal by category (it goes to
// the chat), and a goal's sheet. The host pushes the list (agent.goals); it is kept as last heard while offline.
import type { GoalSummary, ScheduleView } from '@mose/protocol';
import { ChevronRight, Target } from 'lucide-react';
import { useMemo, useState } from 'react';
import { NotConnected } from '@/components/not-connected.tsx';
import { PageHeader } from '@/components/page-header.tsx';
import { PageFrame, pageColumn } from '@/components/page-layout.tsx';
import type { PageProps } from '@/components/pages.tsx';
import { SectionHeading } from '@/components/section-heading.tsx';
import { Empty, EmptyDescription, EmptyMedia } from '@/components/ui/empty';
import { Item, ItemActions, ItemContent, ItemDescription, ItemMedia, ItemTitle } from '@/components/ui/item';
import { ScrollArea } from '@/components/ui/scroll-area';
import { useNow } from '@/hooks/use-now.ts';
import { useTimeZone } from '@/hooks/use-time-zone.ts';
import { useAppState, useSituation, useUnavailable } from '@/lib/connection/context.ts';
import { goalMeta, goalStatusLabel, groupGoals } from '@/lib/goals.ts';
import { t } from '@/lib/i18n.ts';
import { cn } from '@/lib/utils';
import { CreateGoal } from './create-goal.tsx';
import { GoalSheet } from './goal-sheet.tsx';
import { CATEGORY_ICONS, GoalStatusDot } from './goal-style.tsx';

export function GoalsPage({ compact }: PageProps) {
  const goals = useAppState(state => state.goals.list);
  const schedules = useAppState(state => state.schedules);
  const unavailable = useUnavailable('goals');
  const [openId, setOpenId] = useState<string>();

  return (
    <PageFrame label={t('Goals')} compact={compact}>
      <PageHeader title={t('Goals')} />
      {unavailable ? (
        <NotConnected className="flex-1" />
      ) : (
        <ScrollArea className="min-h-0 flex-1">
          <div className={cn(pageColumn({ compact }), 'flex flex-col gap-6 pt-2 pb-10')}>
            <p className="text-muted-foreground text-subheadline">
              {t(
                'What you pursue over time. The agent checks on each goal with scheduled tasks and records how it goes.',
              )}
            </p>
            <GoalList goals={goals} schedules={schedules} onOpen={setOpenId} />
            <CreateGoal />
          </div>
        </ScrollArea>
      )}
      <GoalSheet
        goalId={openId}
        summary={goals?.find(goal => goal.id === openId)}
        onClose={() => setOpenId(undefined)}
      />
    </PageFrame>
  );
}

interface GoalListProps {
  goals: readonly GoalSummary[] | undefined;
  schedules: readonly ScheduleView[];
  onOpen(id: string): void;
}

export function GoalList({ goals, schedules, onOpen }: GoalListProps) {
  const offline = useSituation().blocked.actions;
  const groups = useMemo(() => groupGoals(goals ?? []), [goals]);
  // Offline before the list came, the area stays empty: the status line under the agent's name says why.
  if (!goals) return offline ? null : <p className="text-muted-foreground text-subheadline">{t('Loading…')}</p>;
  if (goals.length === 0)
    return (
      <Empty>
        <EmptyMedia variant="icon">
          <Target />
        </EmptyMedia>
        <EmptyDescription>
          {t('No goals yet. Pick a category below to talk it through with the agent.')}
        </EmptyDescription>
      </Empty>
    );
  return groups.map(group => (
    <section key={group.status} aria-label={goalStatusLabel(group.status)}>
      <SectionHeading>
        <GoalStatusDot status={group.status} />
        {goalStatusLabel(group.status)}
        {group.status === 'active' && ` · ${group.goals.length}`}
      </SectionHeading>
      {group.goals.map(goal => (
        <GoalItem key={goal.id} goal={goal} schedules={schedules} onOpen={() => onOpen(goal.id)} />
      ))}
    </section>
  ));
}

/** The soonest next run of the goal's tasks that are still going. */
export function nextCheck(goal: GoalSummary, schedules: readonly ScheduleView[]): string | undefined {
  return schedules
    .filter(s => goal.scheduleIds.includes(s.id) && s.status === 'active' && s.nextAt)
    .map(s => s.nextAt!)
    .sort()[0];
}

function GoalItem({
  goal,
  schedules,
  onOpen,
}: {
  goal: GoalSummary;
  schedules: readonly ScheduleView[];
  onOpen(): void;
}) {
  const zone = useTimeZone();
  useNow();
  const Icon = CATEGORY_ICONS[goal.category];
  const ended = goal.status === 'done' || goal.status === 'dropped';
  return (
    <Item
      className={cn('items-start px-2 text-left hover:bg-accent/60', ended && 'opacity-70')}
      render={<button type="button" onClick={onOpen} />}
    >
      <ItemMedia variant="tile">
        <Icon />
      </ItemMedia>
      <ItemContent className="min-w-0 gap-0.5">
        <ItemTitle className="text-subheadline/5">{goal.title}</ItemTitle>
        <ItemDescription className="wrap-anywhere text-subheadline/5">
          {goal.latest ?? t('No progress recorded yet')}
        </ItemDescription>
        <ItemDescription className="text-caption-1/4">
          {goalMeta(goal, nextCheck(goal, schedules), zone)}
        </ItemDescription>
      </ItemContent>
      <ItemActions className="self-center">
        <ChevronRight className="size-4 text-muted-foreground" />
      </ItemActions>
    </Item>
  );
}
