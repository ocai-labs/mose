// The Goals page's slice of the page's domains: every goal, pushed in `agent.goals` (after welcome and whenever one
// changes); one goal's detail is asked when its sheet opens, and the user's status change answers with it.
import type { GoalDetail, GoalStatus, GoalSummary, ServerMessage } from '@mose/protocol';
import type { DomainLink } from './domain.ts';

export interface GoalsSlice {
  /** Undefined until the host sends them; kept as last heard while offline. */
  list: readonly GoalSummary[] | undefined;
}

export const INITIAL_GOALS: GoalsSlice = { list: undefined };

export function goalsReducer(slice: GoalsSlice, message: ServerMessage): GoalsSlice {
  if (message.t === 'agent.goals') return { list: message.goals };
  return slice;
}

export class GoalsActions {
  readonly #link: DomainLink<GoalsSlice>;

  constructor(link: DomainLink<GoalsSlice>) {
    this.#link = link;
  }

  /** One goal with its description and timeline; rejects for one the host no longer has. */
  async detail(goalId: string): Promise<GoalDetail> {
    return (await this.#link.request({ t: 'goal.get', goalId }, 'goal.detail')).goal;
  }

  /** Pause, resume, complete or drop it; its tasks follow. Resolves with the goal as it is now. */
  async setStatus(goalId: string, status: GoalStatus): Promise<GoalDetail> {
    return (await this.#link.request({ t: 'goal.setStatus', goalId, status }, 'goal.detail')).goal;
  }
}
