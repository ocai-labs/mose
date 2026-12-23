// The Goals page's messages (packages/protocol goals.ts): the list, one goal, and the user's status change. A refusal
// (an unknown id) reaches the page as an `input` error with its text.
import type { ClientMessageOf, ServerMessage } from '@mose/protocol';
import { InputError } from '../chat/conversation.ts';
import { GoalError, type Goals } from './goals.ts';

type GoalKinds = 'goal.list' | 'goal.get' | 'goal.setStatus';

export interface GoalPageIo<P> {
  reply(page: P, message: ServerMessage): void;
  notYet(page: P, requestId: string | undefined): void;
}

function refusing<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof GoalError) throw new InputError(error.message);
    throw error;
  }
}

export function goalHandlers<P>(
  goals: Pick<Goals, 'list' | 'detail' | 'setStatus'> | undefined,
  io: GoalPageIo<P>,
): { [K in GoalKinds]: (page: P, message: ClientMessageOf<K>) => void } {
  return {
    'goal.list': (page, { requestId }) => {
      if (!goals) return io.notYet(page, requestId);
      io.reply(page, { t: 'goal.listing', requestId, goals: goals.list() });
    },
    'goal.get': (page, { requestId, goalId }) => {
      if (!goals) return io.notYet(page, requestId);
      io.reply(page, { t: 'goal.detail', requestId, goal: refusing(() => goals.detail(goalId)) });
    },
    'goal.setStatus': (page, { requestId, goalId, status }) => {
      if (!goals) return io.notYet(page, requestId);
      refusing(() => goals.setStatus(goalId, status, 'user'));
      io.reply(page, { t: 'goal.detail', requestId, goal: goals.detail(goalId) });
    },
  };
}
