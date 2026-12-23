// The dev mock host's scheduled reminders and tasks (mock-host.ts): the list it sends as `schedules`, the reminder
// cards and scheduled runs it posts, and schedule.action. Dev only; never part of the build.
//
//   remind   a reminder "in 5 seconds": the reminder card comes into the conversation then
//   task     a task whose first run starts in a few seconds: its header, two browser steps, the answer, a status
//   quiet    the same, but the run finds nothing: once it ends it is dropped from the history with a fresh chat.reset
//            to the pages holding that conversation
// As with the real host: a run's header is run-<runId> and a reminder reminder-<runId>; a run stopped midway, or one
// the user wrote into, is kept and done; Run now while a run of it goes, or while its conversation is busy, is refused.
import { randomUUID } from 'node:crypto';
import {
  type ChatItem,
  type ClientMessage,
  MAIN,
  type RunStatus,
  type ScheduleView,
  type ServerMessage,
} from '@mose/protocol';
import {
  broadcast,
  browse,
  browser,
  type Client,
  conversations,
  idle,
  put,
  resetOf,
  setHolder,
  setTurn,
  sleep,
  streamAnswer,
  touch,
} from './mock-chat.ts';
import { addActivity, notify, runDone } from './mock-feed.ts';

const minutesFrom = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

export const schedules: ScheduleView[] = [
  {
    id: 'sched-water',
    conversation: MAIN,
    title: 'Drink water',
    kind: 'reminder',
    status: 'active',
    text: 'Time for a glass of water.',
    when: 'Every 2 hours',
    ends: 'Until Dec 31',
    timing: { type: 'interval', minutes: 120 },
    until: '2026-12-31T23:59:00.000Z',
    runCount: 3,
    nextAt: minutesFrom(70),
    lastRunAt: minutesFrom(-50),
    lastStatus: 'sent',
  },
  {
    id: 'sched-domains',
    conversation: 'domains',
    title: 'Check domain prices',
    kind: 'task',
    status: 'active',
    text: 'Check whether example.com is under $20 and say what changed since the last check.',
    when: 'Every day at 09:00',
    ends: 'No end',
    timing: { type: 'daily', time: '09:00' },
    runCount: 2,
    nextAt: minutesFrom(60 * 14),
    lastRunAt: minutesFrom(-60 * 10),
    lastStatus: 'done',
    lastResult: 'example.com dropped to $24.',
    runs: [
      { at: minutesFrom(-60 * 34), status: 'no_change' },
      { at: minutesFrom(-60 * 10), status: 'done', result: 'example.com dropped to $24.' },
    ],
  },
];

/** The list as the host sends it: soonest first, those with no next time last. */
export function schedulesMessage(): ServerMessage {
  const sorted = [...schedules].sort((a, b) => (a.nextAt ?? '~').localeCompare(b.nextAt ?? '~'));
  return { t: 'schedules', schedules: sorted };
}
export const sendSchedules = () => broadcast(schedulesMessage());

// What the seeded conversations already hold: a reminder near the end of main (it went off late: the computer was
// asleep when it was due), and the domain topic's latest run with its answer.
conversations.get(MAIN)?.history.push({
  id: 'reminder-seed',
  kind: 'reminder',
  scheduleId: 'sched-water',
  title: 'Drink water',
  text: 'Time for a glass of water.',
  at: minutesFrom(-50),
  late: true,
  slot: minutesFrom(-75),
});
conversations.get('domains')?.history.push(
  {
    id: 'run-seed',
    kind: 'run',
    scheduleId: 'sched-domains',
    title: 'Check domain prices',
    turnId: 'run-seed-turn',
    at: minutesFrom(-60 * 10),
    n: 2,
    late: true,
    status: 'done',
  },
  {
    id: 'run-seed-answer',
    kind: 'agent',
    text: 'example.com dropped to **$24** (it was $29 yesterday). Still above your $20 limit.',
    done: true,
    turnId: 'run-seed-turn',
    phase: 'final_answer',
    at: minutesFrom(-60 * 10 + 1),
  },
);

/** A turn that only answers (no browsing): what the agent says after it created a schedule. */
async function answerOnly(id: string, text: string, tool: { title: string; detail: string }) {
  const conversation = conversations.get(id);
  if (!conversation) return;
  const run = { cancelled: false };
  conversation.running = run;
  const turnId = randomUUID();
  setTurn(id, {
    turnId,
    phase: 'thinking',
    canInterrupt: true,
    input: 'send',
    activity: { key: 'thinking', text: 'Thinking…' },
  });
  await sleep(700);
  put(id, {
    id: `${turnId}-tool`,
    kind: 'tool',
    tool: 'schedule_create',
    done: true,
    success: true,
    turnId,
    presentation: tool,
  });
  setTurn(id, {
    turnId,
    phase: 'answering',
    canInterrupt: true,
    input: 'send',
    activity: { key: 'answering', text: 'Writing…' },
  });
  await streamAnswer(id, turnId, run, text);
  if (conversation.running === run) conversation.running = undefined;
  setTurn(id, idle(run.cancelled ? 'interrupted' : 'completed'));
}

function addSchedule(
  conversation: string,
  schedule: Omit<ScheduleView, 'id' | 'conversation' | 'status' | 'runCount'>,
) {
  const view: ScheduleView = { id: randomUUID(), conversation, status: 'active', runCount: 0, ...schedule };
  schedules.push(view);
  sendSchedules();
  return view;
}

/** A schedule ran: its count, last run and run log. */
function ran(schedule: ScheduleView, status: RunStatus, result: string | undefined, manual: boolean) {
  const at = new Date().toISOString();
  schedule.lastRunAt = at;
  schedule.lastStatus = status;
  if (result) schedule.lastResult = result;
  schedule.runs = [
    ...(schedule.runs ?? []),
    { at, status, ...(result ? { result } : {}), ...(manual ? { manual: true } : {}) },
  ].slice(-10);
  delete schedule.running;
  if (schedule.maxRuns !== undefined && schedule.runCount >= schedule.maxRuns) {
    schedule.status = 'done';
    delete schedule.nextAt;
  }
  sendSchedules();
}

/** The reminder goes off in its conversation: the host posts it, no model turn (on time here; the seeded one in main
 * shows a late one). */
function remind(schedule: ScheduleView, manual = false) {
  if (!conversations.has(schedule.conversation)) return;
  schedule.runCount++;
  put(schedule.conversation, {
    id: `reminder-${randomUUID()}`,
    kind: 'reminder',
    scheduleId: schedule.id,
    title: schedule.title,
    text: schedule.text,
    at: new Date().toISOString(),
  });
  touch(schedule.conversation, { unread: true });
  ran(schedule, 'sent', undefined, manual);
  // A reminder goes to Activity only (not the review's feed), and pops up.
  addActivity({
    conversation: schedule.conversation,
    kind: 'reminder',
    title: schedule.title,
    summary: schedule.text,
    status: 'sent',
    scheduleId: schedule.id,
    kept: true,
  });
  notify({ kind: 'reminder', title: schedule.title, text: schedule.text, conversation: schedule.conversation });
}

const ANSWERS: Record<'done' | 'no_change', string> = {
  done: 'The page changed: **example.com** is now $18 (it was $24). That is under your $20 limit.',
  no_change: 'Nothing new on the page since the last check.',
};

/** A skipped run tries again this much later (5 minutes in the real host). */
const RETRY_MS = 5_000;

/** A task's time came: it runs, unless its conversation is busy (the user's turn, another run) or there is no model;
 * then it is skipped and tries again a little later, as the real host does. */
function fire(schedule: ScheduleView, outcome: 'done' | 'no_change') {
  if (schedule.status !== 'active') return;
  const conversation = conversations.get(schedule.conversation);
  if (!conversation) return;
  if (conversation.running || schedule.running || browser.noModel) {
    setTimeout(() => fire(schedule, outcome), RETRY_MS);
    return;
  }
  void runTask(schedule, outcome);
}

/**
 * One run of a task in its conversation: the header, the agent browsing and answering, then the header's status. A
 * no_change run streams like any other and is then dropped from the history: the pages holding the conversation hear
 * a fresh chat.reset. Its conversation must be free (fire and Run now check).
 */
async function runTask(schedule: ScheduleView, outcome: 'done' | 'no_change', manual = false) {
  const id = schedule.conversation;
  const conversation = conversations.get(id);
  if (!conversation || conversation.running) return;
  const run: { cancelled: boolean; joined?: boolean } = { cancelled: false };
  conversation.running = run;
  const runId = randomUUID();
  const turnId = randomUUID();
  schedule.running = true;
  const n = ++schedule.runCount;
  sendSchedules();
  const at = new Date().toISOString();
  const header = (status?: RunStatus): ChatItem => ({
    id: `run-${runId}`,
    kind: 'run',
    scheduleId: schedule.id,
    title: schedule.title,
    turnId,
    at,
    n,
    ...(manual ? { manual: true as const } : {}),
    ...(status ? { status } : {}),
  });
  put(id, header());
  setTurn(id, {
    turnId,
    phase: 'preparing',
    canInterrupt: true,
    input: 'send',
    activity: { key: 'preparing', text: 'Getting ready…' },
  });
  await sleep(600);
  setTurn(id, {
    turnId,
    phase: 'thinking',
    canInterrupt: true,
    input: 'send',
    activity: { key: 'thinking', text: 'Thinking…' },
  });
  await sleep(800);
  if (await browse(id, turnId, run, false)) {
    setTurn(id, {
      turnId,
      phase: 'answering',
      canInterrupt: true,
      input: 'send',
      activity: { key: 'answering', text: 'Writing…' },
    });
    await streamAnswer(id, turnId, run, ANSWERS[outcome]);
  }
  setHolder('none');
  if (conversation.running === run) conversation.running = undefined;
  // Stopped midway, or written into by the user, the run is kept and done.
  const status: RunStatus = run.cancelled || run.joined ? 'done' : outcome;
  if (status === 'no_change') {
    conversation.history = conversation.history.filter(item => !('turnId' in item) || item.turnId !== turnId);
    setTurn(id, idle());
    const reset = resetOf(id);
    if (reset) broadcast(reset);
  } else {
    setTurn(id, idle(run.cancelled ? 'interrupted' : 'completed'));
    put(id, header(status));
    touch(id, { unread: true });
  }
  const result = status === 'no_change' ? undefined : ANSWERS[outcome].replaceAll('**', '');
  ran(schedule, status, result, manual);
  runDone({ conversation: id, title: schedule.title, status, result, turnId, scheduleId: schedule.id });
}

/** The script for `remind`, `task` and `quiet` typed in a conversation; undefined for anything else. */
export function scheduleCommand(text: string): ((id: string) => Promise<void>) | undefined {
  const command = text.trim();
  if (command === 'remind')
    return async id => {
      const schedule = addSchedule(id, {
        title: 'Drink water',
        kind: 'reminder',
        text: 'Time for a glass of water.',
        when: 'Once, in 5 seconds',
        ends: 'After 1 time',
        timing: { type: 'once', at: new Date(Date.now() + 5_000).toISOString() },
        maxRuns: 1,
        nextAt: new Date(Date.now() + 5_000).toISOString(),
      });
      await answerOnly(id, 'Okay, I will remind you to drink water in 5 seconds.', {
        title: 'Set a reminder',
        detail: 'Drink water, in 5 seconds.',
      });
      setTimeout(() => {
        if (schedule.status === 'active') remind(schedule);
      }, 5_000);
    };
  if (command === 'task' || command === 'quiet')
    return async id => {
      const schedule = addSchedule(id, {
        title: command === 'task' ? 'Watch the domain price' : 'Watch the release page',
        kind: 'task',
        text: 'Check the page and say what changed since the last check.',
        when: 'Every 15 minutes',
        ends: 'No end',
        timing: { type: 'interval', minutes: 15 },
        nextAt: new Date(Date.now() + 4_000).toISOString(),
      });
      await answerOnly(id, 'Scheduled: I will check the page every 15 minutes. The first run starts in a moment.', {
        title: 'Schedule a task',
        detail: 'Every 15 minutes.',
      });
      setTimeout(() => fire(schedule, command === 'task' ? 'done' : 'no_change'), 4_000);
    };
}

/** A deleted topic's schedules go with it. */
export function dropSchedules(conversation: string) {
  const kept = schedules.filter(schedule => schedule.conversation !== conversation);
  if (kept.length === schedules.length) return;
  schedules.splice(0, schedules.length, ...kept);
  sendSchedules();
}

/**
 * Pause, resume, cancel or Run now. Refused with the requestId, in the host's words (the page translates them): an
 * unknown or ended schedule, and Run now while a run of it goes, while its conversation is busy, or with no model.
 */
export function scheduleAction(client: Client, message: Extract<ClientMessage, { t: 'schedule.action' }>) {
  const schedule = schedules.find(entry => entry.id === message.scheduleId);
  const refuse = (text: string) =>
    client.send({
      t: 'error',
      code: 'input',
      message: text,
      ...(message.requestId ? { requestId: message.requestId } : {}),
    });
  if (!schedule) return refuse('This schedule no longer exists.');
  if (schedule.status === 'done' || schedule.status === 'cancelled') return refuse('This schedule has ended.');
  switch (message.action) {
    case 'pause':
      schedule.status = 'paused';
      break;
    case 'resume':
      schedule.status = 'active';
      break;
    case 'cancel':
      schedule.status = 'cancelled';
      delete schedule.nextAt;
      break;
    case 'runNow': {
      if (schedule.running) return refuse('It is already running.');
      if (schedule.kind === 'reminder') return remind(schedule, true);
      if (browser.noModel) return refuse('No model is set up.');
      if (conversations.get(schedule.conversation)?.running)
        return refuse('It cannot run right now; try again in a moment.');
      void runTask(schedule, 'done', true);
      return;
    }
  }
  sendSchedules();
}
