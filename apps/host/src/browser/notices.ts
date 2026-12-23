// Every browser event the host reports comes as a pair: what the model reads (what happened and what to do) and
// what the user reads (a notice in the chat). Built from trusted facts only, never page text.
import { localDate, localTime } from '../shared/time.ts';
import type { GuardEvent, SiteBlock } from './guard.ts';

const clock = (at: number) => `${localDate(at)} ${localTime(at)}`;

/** Model-facing: the call's site is blocked because it kept crashing the browser. */
export function blockedSiteText(block: SiteBlock): string {
  return (
    `Not opened: ${block.site} crashed the browser ${block.crashes} times within 24 hours, so the host blocks it until ${clock(block.until)} (user time). ` +
    'Do not retry it or reach it another way; tell the user and suggest another site.'
  );
}

/** Model-facing: the call ended because Chromium crashed or hung, and what the guard did about it. */
export function crashText(event: GuardEvent | undefined): string {
  if (event?.kind === 'reopened')
    return 'The user closed the browser while they held it; it was reopened, and open tabs are lost. Open the page again if you still need it.';
  if (event?.kind === 'recovered')
    return 'The browser stopped and came back by itself; open tabs and page state may be lost. Open the page again if you still need it.';
  if (event?.kind === 'restarted')
    return (
      'The browser crashed or stopped responding and was restarted; open tabs and page state are lost. ' +
      (event.block
        ? blockedSiteText(event.block)
        : 'If the same site crashes it again it is blocked for 24 hours, so prefer another site if one will do.')
    );
  if (event?.kind === 'gave-up')
    return `The browser keeps crashing, so it stays off until ${clock(event.until)} (user time). Do not call browser tools again in this turn; tell the user.`;
  return 'The browser crashed and could not be restarted; browser tools are unavailable for now. Do not call them again in this turn; tell the user.';
}

/**
 * User-facing notice for a guard outcome; empty when there is nothing to tell. A browser that came back needs none
 * (the agent is told and carries on), unless it blocked the site that crashed it.
 */
export function crashNotice(event: GuardEvent): string {
  if (event.kind === 'reopened' || event.kind === 'recovered') return '';
  if (event.kind === 'gave-up')
    return `The browser crashed ${event.restarts} times in 30 minutes. Automatic restarts have stopped until ${clock(event.until)}.`;
  const where = event.site ? ` while visiting ${event.site}` : '';
  if (event.kind === 'restarted')
    return event.block
      ? `The browser crashed${where}. ${event.block.site} has crashed it ${event.block.crashes} times in 24 hours and stays blocked until ${clock(event.block.until)}.`
      : '';
  return `The browser crashed${where} and could not restart; browser tools are unavailable for now.`;
}

/** Model-facing: a browser call cut short because the user wrote (or stopped the task) meanwhile. */
export const USER_MESSAGE_ENDED =
  'Cut short: the user sent a new message (or stopped the task) while this browser call was running, so it ended early and may have only partly run. ' +
  "Read the user's new message and adjust before calling browser tools again; do not redo work it makes unnecessary.";
/** Model-facing: a browser call that never ran because a newer user message is waiting. */
export const USER_MESSAGE_HELD =
  'Not run: the user sent a new message. Read it and adjust before calling browser tools again; do not redo work it makes unnecessary.';
/** Model-facing: the browser waits for the user, so the host refuses further browser calls in this turn. */
export const WAITING_FOR_USER =
  'Not run: the browser is waiting for the user (see the earlier browser result). Tell the user briefly what is needed and end your turn; the host resumes the task when they hand the browser back.';
