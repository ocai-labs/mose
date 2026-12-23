// The dev mock host's conversations (mock-host.ts): main and a few side chats, each with its history and turn, and the
// scripted agent that answers in them. Dev only; never part of the build.
import { randomUUID } from 'node:crypto';
import {
  type ChatFile,
  type ChatItem,
  type ContextUse,
  isMain,
  MAIN,
  MAX_TITLE,
  MAX_WINDOW_SUMMARY,
  type ServerMessage,
  type Topic,
  type TurnState,
} from '@mose/protocol';

export interface Client {
  send(message: ServerMessage): void;
  /** The conversations it holds: main from hello, a topic once loaded (or created) there. */
  holds: Set<string>;
}
/** The pages that said hello: only they hear broadcasts, as with the real host; a chat.reset only those holding its
 * conversation. */
export const clients = new Set<Client>();
export const broadcast = (message: ServerMessage) => {
  const only = message.t === 'chat.reset' ? (message.conversation ?? MAIN) : undefined;
  for (const client of clients) if (only === undefined || client.holds.has(only)) client.send(message);
};

export interface Conversation {
  history: ChatItem[];
  turn: TurnState;
  /** The turn going on; joined: the user wrote into it (a scheduled run they joined is kept). */
  running: { cancelled: boolean; joined?: boolean } | undefined;
  /** How full its context was at its latest model step; absent before the first. */
  context: ContextUse | undefined;
}

export const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
export const freshTurn = (): TurnState => ({ seq: 1, phase: 'idle', canInterrupt: false, input: 'send' });

/** `conversation` on an event: absent for main. */
export const tag = (id: string) => (isMain(id) ? {} : { conversation: id });

export const conversations = new Map<string, Conversation>();

/** How many items a chat.reset carries: the newest page. */
export const PAGE = 20;

/** The newest page of a conversation with its turn and context, as chat.reset (echoing a conversation.load's id). */
export function resetOf(id: string, requestId?: string): ServerMessage | undefined {
  const conversation = conversations.get(id);
  if (!conversation) return;
  const { history, turn, context } = conversation;
  return {
    t: 'chat.reset',
    items: history.slice(-PAGE),
    more: history.length > PAGE,
    turn,
    ...tag(id),
    ...(context ? { context } : {}),
    ...(requestId ? { requestId } : {}),
  };
}
export const topics: Topic[] = [];
export const browser = { holder: 'none' as 'agent' | 'user' | 'none', noModel: false };

const mainHistory: ChatItem[] = [];
for (let index = 0; index < 40; index++) {
  mainHistory.push({
    id: `old-u${index}`,
    kind: 'user',
    text: `Earlier question ${index + 1}`,
    at: minutesAgo(3000 - index * 60),
  });
  mainHistory.push({
    id: `old-a${index}`,
    kind: 'agent',
    text: `Earlier answer ${index + 1}, with **bold** text and a link: https://example.com/page-${index}`,
    done: true,
    at: minutesAgo(2999 - index * 60),
    phase: 'final_answer',
  });
}
// A reply that searched the web on a ChatGPT plan (the search shows no card): the answer with the pages it cites (and
// one of Codex's private citation marks, which the page leaves out).
mainHistory.push(
  { id: 'search-u', kind: 'user', text: 'Which Node.js version is LTS now?', at: minutesAgo(20) },
  {
    id: 'search-a',
    kind: 'agent',
    text: 'Node.js 26 is the Active LTS line now \uE200cite\uE202turn0search0\uE201; Node 24 is in maintenance until April 2028.',
    done: true,
    turnId: 'search-turn',
    at: minutesAgo(19),
    phase: 'final_answer',
    sources: [
      { url: 'https://nodejs.org/en/about/previous-releases', title: 'Node.js — Node.js Releases' },
      { url: 'https://endoflife.date/nodejs', title: 'Node.js | endoflife.date' },
      { url: 'https://github.com/nodejs/release', title: 'nodejs/release: Node.js Release Working Group' },
    ],
  },
);
const CONTEXT_WINDOW = 128_000;
export const contextOf = (used: number): ContextUse => ({
  used,
  window: CONTEXT_WINDOW,
  percent: Math.min(100, (used / CONTEXT_WINDOW) * 100),
});
/** The summary a window divider carries over, as the host would write it (at most MAX_WINDOW_SUMMARY characters). */
const windowSummary = () =>
  [
    'The user is planning a weekend in Sacramento and asked about the weather several times.',
    '- Saturday looks sunny, a high of 74°F; Sunday may rain in the afternoon.',
    '- They prefer outdoor plans before noon and asked to keep the budget under $300.',
    'Still open: whether to book the river tour (they wanted to check with a friend first).',
  ]
    .join('\n')
    .slice(0, MAX_WINDOW_SUMMARY);
const windowItem = (at: string): ChatItem => ({ id: randomUUID(), kind: 'window', at, summary: windowSummary() });
// A window the host started between earlier messages.
mainHistory.splice(60, 0, windowItem(minutesAgo(3000 - 30 * 60 + 1)));
conversations.set(MAIN, { history: mainHistory, turn: freshTurn(), running: undefined, context: contextOf(12_400) });

/** A side chat with a short exchange `minutes` ago. */
function seedTopic(id: string, title: string, minutes: number, extra: Partial<Topic> = {}) {
  const at = minutesAgo(minutes);
  topics.push({
    id,
    title,
    createdAt: minutesAgo(minutes + 600),
    updatedAt: at,
    pinned: false,
    archived: false,
    unread: false,
    busy: false,
    waiting: false,
    ...extra,
  });
  conversations.set(id, {
    history: [
      { id: `${id}-u1`, kind: 'user', text: `Let's work on: ${title}`, at: minutesAgo(minutes + 1) },
      { id: `${id}-a1`, kind: 'agent', text: `On it. Notes for **${title}** go here.`, done: true, at },
    ],
    turn: freshTurn(),
    running: undefined,
    context: contextOf(3_000 + title.length * 40),
  });
}
seedTopic('leetcode', 'Track daily LeetCode interview questions', 30, { unread: true });
seedTopic('trip', 'Plan the Kyoto trip', 300, { pinned: true });
seedTopic('domains', 'Watch domain price drops', 60 * 26);
seedTopic('taxes', 'Collect 2026 tax documents', 60 * 24 * 9, { archived: true });

export const topicById = (id: string) => topics.find(topic => topic.id === id);

/** Every topic, newest activity first, to every page. */
export const sendTopics = () =>
  broadcast({ t: 'chat.topics', topics: [...topics].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) });

/** A new topic's title from its first message, as the host makes it: one line, cut to MAX_TITLE with an ellipsis. */
export function titleOf(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > MAX_TITLE ? `${line.slice(0, MAX_TITLE - 1).trimEnd()}…` : line;
}

export function createTopic(text: string): string {
  const id = randomUUID();
  const now = new Date().toISOString();
  topics.push({
    id,
    title: titleOf(text) || 'New side chat',
    createdAt: now,
    updatedAt: now,
    pinned: false,
    archived: false,
    unread: false,
    busy: false,
    waiting: false,
  });
  conversations.set(id, { history: [], turn: freshTurn(), running: undefined, context: undefined });
  return id;
}

/** The topic changed: its time moves, busy follows its turn, and a finished answer is unread. */
export function touch(id: string, change: Partial<Topic> = {}) {
  const topic = topicById(id);
  if (!topic) return;
  Object.assign(topic, { updatedAt: new Date().toISOString(), ...change });
  sendTopics();
}

export const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** The conversation's turn changed; busy and waiting in the topic list follow it. A deleted conversation is skipped
 * (its turn may still be winding down). */
export function setTurn(id: string, next: Omit<TurnState, 'seq'>) {
  const conversation = conversations.get(id);
  if (!conversation) return;
  conversation.turn = { ...next, seq: conversation.turn.seq + 1 };
  broadcast({ t: 'chat.turn', ...conversation.turn, ...tag(id) });
  const topic = topicById(id);
  if (!topic) return;
  const busy = next.phase !== 'idle';
  const waiting = next.pending?.kind === 'browser';
  if (topic.busy !== busy || topic.waiting !== waiting) touch(id, { busy, waiting });
}

/** A model step ended: the conversation's context grew a little. */
export function stepped(id: string) {
  const conversation = conversations.get(id);
  if (!conversation) return;
  conversation.context = contextOf((conversation.context?.used ?? 2_000) + 1_500 + Math.round(Math.random() * 1_000));
  broadcast({ t: 'chat.context', context: conversation.context, ...tag(id) });
}

export const idle = (outcome: 'completed' | 'interrupted' = 'completed'): Omit<TurnState, 'seq'> => ({
  phase: 'idle',
  canInterrupt: false,
  input: browser.noModel ? 'none' : 'send',
  ...(browser.noModel ? { blocked: 'noModel' } : {}),
  last: { outcome, at: new Date().toISOString() },
});

/** An item added or replaced; a deleted conversation is skipped. */
export function put(id: string, item: ChatItem) {
  const conversation = conversations.get(id);
  if (!conversation) return;
  const { history } = conversation;
  const index = history.findIndex(entry => entry.id === item.id);
  if (index >= 0) history[index] = item;
  else history.push(item);
  broadcast({ t: 'chat.item', item, ...tag(id) });
}

export const setHolder = (holder: typeof browser.holder) => {
  browser.holder = holder;
  broadcast({ t: 'browser.holder', holder });
};

/** A picture of a page for a step card: a grey page with the URL in its address bar. */
export const thumbnail = (label: string) =>
  `data:image/svg+xml;base64,${Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="#e9eaeb"/><rect x="24" y="24" width="592" height="40" rx="8" fill="#fff"/><text x="40" y="52" font-family="sans-serif" font-size="18" fill="#555">${label}</text></svg>`,
  ).toString('base64')}`;

const LONG = `Here is the forecast for **Sacramento** tomorrow:

| Time | Temp | Sky |
| --- | --- | --- |
| 9 AM | 58°F | Clear |
| 3 PM | 74°F | Sunny |
| 9 PM | 61°F | Clear |

\`\`\`ts
const high = Math.max(58, 74, 61);
\`\`\`

\`\`\`mermaid
graph LR
  Morning --> Afternoon --> Evening
\`\`\`

Inline math $E = mc^2$ and a price of $34.99.

https://weather.example.com/sacramento`;

/** `media`: a reply with pictures, a file and a link, each a message of its own in the reply's group. */
const MEDIA = `Here are the two pictures:
![Morning](/work/mock/morning.png) ![Evening](/work/mock/evening.png)
And the notes I wrote:
[notes.txt](/work/mock/notes.txt)
https://example.com`;

const SHORT =
  'Tomorrow in Sacramento: sunny, a high of 74°F and a low of 52°F. Light wind from the north in the afternoon.';

/** One browser step; `wait` makes the first one wait for the user (a sign-in) until they hand the browser back. */
export async function browse(id: string, turnId: string, run: { cancelled: boolean }, wait: boolean) {
  const conversation = conversations.get(id)!;
  const steps = [
    { tool: 'browser_navigate', title: 'Open page', url: 'https://weather.example.com/sacramento' },
    { tool: 'browser_read_page', title: 'Read page', url: 'https://weather.example.com/sacramento' },
  ];
  setHolder('agent');
  for (const [index, step] of steps.entries()) {
    if (run.cancelled) return false;
    const stepId = `${turnId}-step${index}`;
    const item = (status: 'running' | 'cancelled' | 'user_turn' | 'done', done: boolean, extra = {}): ChatItem => ({
      id: stepId,
      kind: 'tool',
      tool: step.tool,
      done,
      turnId,
      presentation: { title: step.title, url: step.url, status, ...extra },
    });
    setTurn(id, {
      turnId,
      phase: 'working',
      canInterrupt: true,
      input: 'send',
      activity: { key: 'tool', tool: step.tool, text: `${step.title}…` },
    });
    put(id, item('running', false));
    await sleep(1200);
    if (run.cancelled) {
      put(id, item('cancelled', true));
      return false;
    }
    if (wait && index === 0) {
      put(id, item('user_turn', false));
      setTurn(id, {
        turnId,
        phase: 'working',
        canInterrupt: true,
        input: 'send',
        activity: { key: 'awaiting.browser', text: 'Waiting for you to sign in' },
        pending: {
          id: 'wait-1',
          kind: 'browser',
          reason: 'login_required',
          text: 'The site asks you to sign in',
          holder: 'agent',
        },
      });
      while (!run.cancelled && conversation.turn.pending) await sleep(300);
      if (run.cancelled) return false;
    }
    const last = index === steps.length - 1;
    put(id, { ...item('done', true, last ? { thumbnail: thumbnail(step.url) } : {}), success: true } as ChatItem);
  }
  return true;
}

/** The turn's final answer, streamed a few characters at a time. */
export async function streamAnswer(id: string, turnId: string, run: { cancelled: boolean }, text: string) {
  const answerId = `${turnId}-answer`;
  const answer = (sent: string, done: boolean): ChatItem => ({
    id: answerId,
    kind: 'agent',
    text: sent,
    done,
    turnId,
    phase: 'final_answer',
    at: new Date().toISOString(),
  });
  put(id, answer('', false));
  let sent = '';
  for (const chunk of text.match(/[\s\S]{1,12}/g) ?? []) {
    if (run.cancelled) break;
    sent += chunk;
    broadcast({ t: 'chat.delta', id: answerId, delta: chunk, ...tag(id) });
    await sleep(60);
  }
  put(id, answer(sent, true));
  stepped(id);
}

/** Say anything and the agent "browses" two steps and answers; `wait`, `long` and `media` change the script (mock-host.ts). */
export async function runTurn(id: string, text: string) {
  const conversation = conversations.get(id)!;
  const run = { cancelled: false };
  conversation.running = run;
  const turnId = randomUUID();
  const live = (phase: TurnState['phase'], activity: TurnState['activity']) =>
    setTurn(id, { turnId, phase, canInterrupt: true, input: 'send', ...(activity ? { activity } : {}) });
  live('preparing', { key: 'preparing', text: 'Getting ready…' });
  await sleep(500);
  live('thinking', { key: 'thinking', text: 'Thinking…' });
  await sleep(900);
  stepped(id);
  if (await browse(id, turnId, run, text.trim() === 'wait')) {
    put(id, {
      id: `${turnId}-memory`,
      kind: 'tool',
      tool: 'memory_search',
      done: true,
      success: true,
      turnId,
      presentation: { title: 'Search memory', detail: 'Looked for **Sacramento**.' },
    });
    live('answering', { key: 'answering', text: 'Writing…' });
    await streamAnswer(id, turnId, run, { long: LONG, media: MEDIA }[text.trim()] ?? SHORT);
  }
  setHolder('none');
  if (conversation.running === run) conversation.running = undefined;
  setTurn(id, idle(run.cancelled ? 'interrupted' : 'completed'));
  if (!run.cancelled) touch(id, { unread: true });
}

/** The user's message in a conversation: steered into a running turn, or a new one (`turn`: the script it runs, the
 * browsing one by default). */
/** The user's message with what came with it: its images, and its files (uploads, kept on the item by reference). */
export function userMessage(
  id: string,
  text: string,
  { images = [], files = [] }: { images?: { data: string }[] | undefined; files?: ChatFile[] | undefined } = {},
  stop = false,
  turn: (id: string, text: string) => Promise<void> = runTurn,
) {
  const conversation = conversations.get(id)!;
  if (stop && conversation.running) conversation.running.cancelled = true;
  // The word `window` starts a new context window before the turn: the host's divider, then the message.
  if (text.trim() === 'window' && (stop || !conversation.running)) put(id, windowItem(new Date().toISOString()));
  put(id, {
    id: randomUUID(),
    kind: 'user',
    text,
    at: new Date().toISOString(),
    ...(images.length ? { images: images.map(image => ({ thumb: image.data })) } : {}),
    ...(files.length ? { files } : {}),
  });
  if (!isMain(id)) touch(id);
  if (conversation.running && !stop) {
    conversation.running.joined = true; // steered into the running turn
    return;
  }
  void turn(id, text).then(() => {
    // After a new topic's first turn the host gives it a short title (a hidden model call in the real host).
    const topic = topicById(id);
    if (topic && topic.title === titleOf(text) && text.length > 24)
      touch(id, { title: titleOf(text.split(/\s+/).slice(0, 4).join(' ')) });
  });
}
