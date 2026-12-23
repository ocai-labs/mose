// The dev mock host's right panel and morning review (mock-host.ts): Activity with the feed entries the review reads,
// the browser takeovers, the agent's identity, and the notices it pops up. Dev only; never part of the build.
//
//   review         the morning review runs now in main: it reads the pending entries and says one line per topic,
//                  with links to them; the page pops a notice up (unless main is open and in front). Upcoming's row
//                  says Running… meanwhile; while main is busy first, it is due and waits for it
//   quiet review   the same, but it has nothing to say: the turn is dropped (a fresh chat.reset) and Activity keeps a
//                  quiet row
//   due review     the review is due but main stays busy for 15 s (Upcoming: Due · waiting for the main chat), then
//                  it runs and says something
// Like the host, the notice and the Activity summary are plain text, and `activity` leaves every entry's detail out:
// the task dialog asks for one entry's (activity.get, answered here; an unknown id is an `input` error).
// Opening a topic, or writing in it, marks its pending entries seen; the review only tells what the user has not seen.
import { randomUUID } from 'node:crypto';
import {
  type ActivityDetail,
  type ActivityEntry,
  type AgentNotice,
  type ChatItem,
  type Identity,
  MAIN,
  type ReviewState,
  type ServerMessage,
  type Takeover,
  topicHref,
} from '@mose/protocol';
import {
  broadcast,
  clients,
  conversations,
  idle,
  put,
  resetOf,
  setTurn,
  sleep,
  streamAnswer,
  topicById,
  touch,
} from './mock-chat.ts';
import type { MockDomain } from './mock-domains.ts';

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();

/** Today's (or tomorrow's) 7:00, the start of the allowed hours in the seeded preferences. */
function sevenOClock(dayOffset: number) {
  const at = new Date();
  at.setDate(at.getDate() + dayOffset);
  at.setHours(7, 0, 0, 0);
  return at.toISOString();
}

/** An Activity row as the mock keeps it: the entry with its detail. */
type Row = ActivityEntry & ActivityDetail;

/** Activity, newest first. */
const activity: Row[] = [
  {
    id: 'act-leetcode',
    conversation: 'leetcode',
    kind: 'run',
    title: 'Daily interview questions',
    summary: 'Two new questions today: LC 480 (sliding window median) and LC 146 (LRU cache).',
    at: hoursAgo(0.5),
    status: 'done',
    scheduleId: 'sched-leetcode',
    kept: true,
    review: 'pending',
  },
  {
    id: 'act-trip',
    conversation: 'trip',
    kind: 'turn',
    title: 'Plan the Kyoto trip · Find a ryokan near Gion',
    summary: 'Found three ryokan near Gion under ¥30,000 a night; the cheapest has no cancellation.',
    at: hoursAgo(5),
    status: 'done',
    kept: true,
    review: 'pending',
    request: 'Find a ryokan near Gion for two nights, under ¥30,000 a night.',
    steps: [
      {
        id: 'trip-1',
        tool: 'browser_navigate',
        done: true,
        success: true,
        presentation: { title: 'Open page', url: 'https://travel.example.com/kyoto/gion' },
      },
      {
        id: 'trip-2',
        tool: 'browser_read_page',
        done: true,
        success: true,
        presentation: { title: 'Read page', url: 'https://travel.example.com/kyoto/gion' },
      },
      {
        id: 'trip-3',
        tool: 'browser_navigate',
        done: true,
        success: false,
        presentation: { title: 'Open page', url: 'https://ryokan.example.jp/', detail: 'The page did not load.' },
      },
      {
        id: 'trip-4',
        tool: 'memory_search',
        done: true,
        success: true,
        presentation: { title: 'Search memory', detail: 'Looked for **Kyoto** preferences.' },
      },
    ],
    reply: `Three ryokan near Gion fit:

| Ryokan | Price | Cancel |
| --- | --- | --- |
| Gion Hanami | ¥28,000 | Free |
| Yasaka-an | ¥26,500 | Free |
| Shirakawa | ¥24,000 | None |`,
    // The host's note: its title and summary are the row's (as the host's view gives them), its lines tell the steps.
    note: {
      title: 'Find a ryokan near Gion',
      summary: 'Found three ryokan near Gion under ¥30,000 a night; the cheapest has no cancellation.',
    },
    lines: [
      { ids: ['trip-1', 'trip-2'], text: 'Read the Gion ryokan list on a travel site', ok: true },
      { ids: ['trip-3'], text: "A ryokan's own site did not load", ok: false },
    ],
  },
  {
    id: 'act-review-today',
    conversation: MAIN,
    kind: 'review',
    title: 'Morning review',
    summary: 'Pointed to the new domain price in Watch domain price drops.',
    at: sevenOClock(0),
    status: 'said',
    kept: true,
    count: 2,
  },
  {
    id: 'act-water',
    conversation: MAIN,
    kind: 'reminder',
    title: 'Drink water',
    summary: 'Time for a glass of water.',
    at: hoursAgo(0.8),
    status: 'sent',
    scheduleId: 'sched-water',
    kept: true,
  },
  {
    id: 'act-domains',
    conversation: 'domains',
    kind: 'run',
    title: 'Check domain prices',
    summary: 'example.com dropped to $24 (it was $29). Still above the $20 limit.',
    at: hoursAgo(10),
    status: 'done',
    scheduleId: 'sched-domains',
    kept: true,
    review: 'reviewed',
  },
  {
    id: 'act-domains-quiet',
    conversation: 'domains',
    kind: 'run',
    title: 'Check domain prices',
    summary: 'No change.',
    at: hoursAgo(34),
    status: 'no_change',
    scheduleId: 'sched-domains',
    kept: false,
  },
  {
    id: 'act-review-yesterday',
    conversation: MAIN,
    kind: 'review',
    title: 'Morning review',
    summary: 'Reviewed 1 entry; nothing to say.',
    at: sevenOClock(-1),
    status: 'quiet',
    kept: false,
    count: 1,
  },
];
activity.sort((a, b) => b.at.localeCompare(a.at));

const takeovers: Takeover[] = [
  { tookOverAt: hoursAgo(26), returnedAt: hoursAgo(25.9), conversation: 'trip' },
  { tookOverAt: hoursAgo(50), returnedAt: hoursAgo(49.5) },
];

/** YYYY-MM-DD, `days` from today (local). */
const localDay = (days: number) => new Date(Date.now() + days * 86_400_000).toLocaleDateString('sv');

const identity: Identity = {
  name: 'Mose',
  dream: {
    date: localDay(-1),
    path: `dreams/${localDay(-1)}.md`,
    userTurns: 23,
    correctionFreeRate: 0.96,
    firstMove: 'Check whether the ryokan answered about the late check-in before suggesting dinner places.',
  },
  bornAt: hoursAgo(24 * 6),
  memoryUpdatedAt: hoursAgo(2),
  consolidation: {
    at: hoursAgo(9),
    report: {
      changed: [
        { path: 'USER.md', note: 'Added that the dentist moved to Friday mornings.' },
        { path: 'projects/kyoto-trip.md', note: 'Kept the ryokan shortlist and dropped the booked flight options.' },
      ],
      kept: 1,
      rejected: 0,
    },
  },
  inboxCount: 2,
};

let lastReviewAt: string | undefined = sevenOClock(0);
/** A review asked for: since when it is due (nextAt stays there while it waits and runs), and whether it runs. */
let pendingReview: { dueAt: string; running: boolean } | undefined;

/**
 * The review's state: due (nextAt in the past) or running while one was asked for; else next at 7:00 tomorrow, quiet
 * hours before 7 and from 22:00, and the entries waiting.
 */
function reviewState(): ReviewState {
  const hour = new Date().getHours();
  const pending = activity.filter(entry => entry.review === 'pending').length;
  if (pendingReview)
    return {
      nextAt: pendingReview.dueAt,
      ...(lastReviewAt ? { lastAt: lastReviewAt } : {}),
      quiet: false,
      pending,
      ...(pendingReview.running ? { running: true } : {}),
    };
  return {
    nextAt: sevenOClock(hour < 7 ? 0 : 1),
    ...(lastReviewAt ? { lastAt: lastReviewAt } : {}),
    quiet: hour < 7 || hour >= 22,
    pending,
  };
}

/** The rows as `activity` carries them: without their detail. */
const listed = ({ request: _request, steps: _steps, reply: _reply, lines: _lines, ...entry }: Row): ActivityEntry =>
  entry;

export const activityMessage = (): ServerMessage => ({
  t: 'activity',
  entries: activity.map(listed),
  review: reviewState(),
});
export const takeoversMessage = (): ServerMessage => ({ t: 'takeovers', takeovers });
export const identityMessage = (): ServerMessage => ({ t: 'identity', ...identity });
const sendActivity = () => broadcast(activityMessage());

/** A new Activity row (newest first). */
export function addActivity(entry: Omit<Row, 'id' | 'at'>) {
  activity.unshift({ id: randomUUID(), at: new Date().toISOString(), ...entry });
  activity.splice(200);
  sendActivity();
}

/** The user opened a topic or wrote in it: what waited there for the review is seen. */
export function seen(conversation: string) {
  let changed = false;
  for (const entry of activity)
    if (entry.conversation === conversation && entry.review === 'pending') {
      entry.review = 'seen';
      changed = true;
    }
  if (changed) sendActivity();
}

/** A user's turn ended: in a topic it goes to the feed (the user may have left it meanwhile; opening it marks it seen). */
export function turnDone(conversation: string, text: string) {
  const topic = topicById(conversation);
  addActivity({
    conversation,
    kind: 'turn',
    title: topic?.title ?? 'Main chat',
    summary: `Answered: ${text.slice(0, 80)}`,
    status: 'done',
    kept: true,
    ...(topic ? { review: 'pending' as const } : {}),
    request: text,
    ...turnDetail(conversation),
  });
}

/** The latest turn's steps and answer in a conversation, for its Activity entry's detail. */
function turnDetail(conversation: string): Pick<ActivityDetail, 'steps' | 'reply'> {
  const history = conversations.get(conversation)?.history ?? [];
  const answer = history.findLast(item => item.kind === 'agent' && item.turnId);
  const turnId = answer && 'turnId' in answer ? answer.turnId : undefined;
  if (!turnId) return {};
  const steps = history.flatMap(item =>
    item.kind === 'tool' && item.turnId === turnId
      ? [{ id: item.id, tool: item.tool, done: item.done, ...pick(item) }]
      : [],
  );
  return {
    ...(steps.length ? { steps } : {}),
    ...(answer?.kind === 'agent' && answer.text ? { reply: answer.text } : {}),
  };
}

const pick = (item: Extract<ChatItem, { kind: 'tool' }>) => ({
  ...(item.success !== undefined ? { success: item.success } : {}),
  ...(item.presentation ? { presentation: item.presentation } : {}),
});

/** One entry's detail, for its dialog. */
export const feed: MockDomain = {
  handlers: {
    'activity.get': (client, { requestId, id }) => {
      const row = activity.find(entry => entry.id === id);
      if (!row)
        return client.send({ t: 'error', code: 'input', message: 'This activity is no longer kept.', requestId });
      const { request, steps, reply, lines } = row;
      const detail: ActivityDetail = {
        ...(request === undefined ? {} : { request }),
        ...(steps === undefined ? {} : { steps }),
        ...(reply === undefined ? {} : { reply }),
        ...(lines === undefined ? {} : { lines }),
      };
      client.send({ t: 'activity.detail', requestId, id, detail });
    },
  },
};

/** A scheduled task's run ended: a kept run in a topic waits in the feed for the review; main's own runs and
 * no_change ones only go to Activity. */
export function runDone(run: {
  conversation: string;
  title: string;
  status: ActivityEntry['status'];
  result: string | undefined;
  turnId: string;
  scheduleId: string;
}) {
  const kept = run.status !== 'no_change';
  addActivity({
    conversation: run.conversation,
    kind: 'run',
    title: run.title,
    summary: run.result ?? 'No change.',
    status: run.status,
    turnId: run.turnId,
    scheduleId: run.scheduleId,
    kept,
    ...(kept && topicById(run.conversation) ? { review: 'pending' as const } : {}),
  });
}

/** The user took the browser over (for the wait in `conversation`, if any) or handed it back. */
export function takeoverChanged(takeover: boolean, conversation?: string) {
  if (takeover) takeovers.unshift({ tookOverAt: new Date().toISOString(), ...(conversation ? { conversation } : {}) });
  else {
    const open = takeovers.find(row => !row.returnedAt);
    if (!open) return;
    open.returnedAt = new Date().toISOString();
  }
  broadcast(takeoversMessage());
}

/** A notice to every page (each decides whether to pop it up). */
export const notify = (notice: Omit<AgentNotice, 'at'>) =>
  broadcast({ t: 'agent.notify', at: new Date().toISOString(), ...notice });

/** Markdown down to the text a notice shows: links become their label, emphasis goes. */
const plain = (text: string) =>
  text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`]/g, '')
    .trim();

/** What the review says about the entries it read: one line per topic, with a link to it. */
function reviewAnswer(entries: ActivityEntry[]): string {
  const lines = entries
    .filter(entry => topicById(entry.conversation))
    .map(entry => `- [${topicById(entry.conversation)!.title}](${topicHref(entry.conversation)}): ${entry.summary}`);
  const unique = [...new Set(lines)];
  if (unique.length === 0)
    return 'Nothing new in your side chats overnight. One thing left from yesterday: Saturday in Sacramento still looks sunny.';
  return `Good morning. From your side chats:\n\n${unique.join('\n')}`;
}

let reviewing = false;

/** The review runs in main once main is free (or after `busyMs`, a main pretending to be busy): `quiet` ends with
 * nothing to say. */
export async function runReview(quiet: boolean, busyMs = 0) {
  if (reviewing) return;
  reviewing = true;
  pendingReview = { dueAt: new Date().toISOString(), running: false };
  sendActivity();
  const main = conversations.get(MAIN)!;
  await sleep(busyMs);
  while (main.running) await sleep(500);
  pendingReview.running = true;
  sendActivity();
  const run = { cancelled: false };
  main.running = run;
  const turnId = randomUUID();
  const entries = activity.filter(entry => entry.review === 'pending');
  setTurn(MAIN, {
    turnId,
    phase: 'thinking',
    canInterrupt: true,
    input: 'send',
    activity: { key: 'thinking', text: 'Reviewing…' },
  });
  await sleep(1200);
  const text = quiet ? 'NO_REPLY' : reviewAnswer(entries);
  if (!quiet) await streamAnswer(MAIN, turnId, run, text);
  if (main.running === run) main.running = undefined;
  setTurn(MAIN, idle(run.cancelled ? 'interrupted' : 'completed'));
  reviewing = false;
  pendingReview = undefined;
  // An interrupted review marks nothing (the real host tries again later).
  if (!run.cancelled) reviewEnded(quiet, entries, text, turnId);
  else sendActivity();
}

/** A finished review: what it read is reviewed; a quiet one leaves main's history and only Activity keeps it. */
function reviewEnded(quiet: boolean, entries: ActivityEntry[], text: string, turnId: string) {
  for (const entry of entries) entry.review = 'reviewed';
  lastReviewAt = new Date().toISOString();
  if (quiet) {
    // Nothing said: the turn leaves the history (it put nothing here, so a reset shows the same items).
    const main = conversations.get(MAIN)!;
    main.history = main.history.filter(item => !('turnId' in item) || item.turnId !== turnId);
    const reset = resetOf(MAIN);
    if (reset) broadcast(reset);
  }
  const count = entries.length;
  const said = plain(text).replace(/\s+/g, ' ');
  addActivity({
    conversation: MAIN,
    kind: 'review',
    title: 'Morning review',
    summary: quiet ? `Reviewed ${count} ${count === 1 ? 'entry' : 'entries'}; nothing to say.` : said.slice(0, 160),
    status: quiet ? 'quiet' : 'said',
    kept: !quiet,
    count,
  });
  if (!quiet) notify({ kind: 'review', title: 'Morning review', text: said.slice(0, 300), conversation: MAIN });
}

/** `review`, `quiet review` and `due review` typed anywhere; false for anything else. */
export function reviewCommand(text: string): boolean {
  const command = text.trim();
  if (command !== 'review' && command !== 'quiet review' && command !== 'due review') return false;
  void runReview(command === 'quiet review', command === 'due review' ? 15_000 : 0);
  return true;
}

/** Every minute the LeetCode topic gets a new digest, as its scheduled task would post it: its unread dot comes on,
 * and the run waits in the feed for the review. */
setInterval(() => {
  if (!conversations.has('leetcode') || clients.size === 0) return;
  const summary = `Today's digest: two new questions (LRU cache, sliding window median).`;
  put('leetcode', { id: randomUUID(), kind: 'agent', text: summary, done: true, at: new Date().toISOString() });
  touch('leetcode', { unread: true });
  addActivity({
    conversation: 'leetcode',
    kind: 'run',
    title: 'Daily interview questions',
    summary,
    status: 'done',
    scheduleId: 'sched-leetcode',
    kept: true,
    review: 'pending',
  });
}, 60_000).unref();
