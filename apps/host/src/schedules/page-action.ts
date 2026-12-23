// A schedule card's buttons on the page (schedule.action): pause, resume, cancel and run now.
import { InputError } from '../chat/conversation.ts';
import type { Scheduler } from './scheduler.ts';
import { ScheduleError, userRefusal } from './when.ts';

export type PageScheduleAction = 'pause' | 'resume' | 'cancel' | 'runNow';

/** Applies the action; a refusal reaches the page as fixed text it translates (USER_REFUSALS), not the tools' words. */
export function pageScheduleAction(
  schedules: Pick<Scheduler, 'update' | 'cancel' | 'runNow'>,
  id: string,
  action: PageScheduleAction,
): void {
  try {
    if (action === 'pause' || action === 'resume')
      schedules.update(id, { status: action === 'pause' ? 'paused' : 'active' });
    else if (action === 'cancel') schedules.cancel(id);
    else schedules.runNow(id);
  } catch (error) {
    if (error instanceof ScheduleError) throw new InputError(userRefusal(error));
    throw error;
  }
}
