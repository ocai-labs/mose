// topic_open and topic_send without a real model. The tools alone: refused without the user's own words in this turn,
// in a turn the host started and after the browser was used; topic_send refuses main, an unknown topic (listing the
// topics) and a busy one, finds a topic by id or exact title, and sends the user's words with the instruction as
// context. Through the real host: the user asks in main for a new topic; the topic appears like any other (chat.topics,
// its items and turn, keeping the agent's title), runs its first turn with the brief and the user's words but not
// main's history, and main shows a link to it. A turn the host started (the review, a scheduled run) is not offered
// either tool, and a call with no matching quote opens nothing.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAIN, type Topic, topicHref } from '@mose/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { createHost, type Host } from '../../src/app.ts';
import { topicLink, topicTools } from '../../src/chat/topic-tools.ts';
import type { ObjectCaller } from '../../src/model/object.ts';
import { Redactor } from '../../src/shared/redact.ts';
import type { HostTool, ToolOutcome, TurnScope } from '../../src/tools/host-tool.ts';
import { TOOLS } from '../../src/tools/registry.ts';
import { fakeConsole, fakeRunner, fakeVncPipe } from './helpers/fake-box.ts';
import { config, listen, page, signUp } from './helpers/host-page.ts';
import { promptText, scriptedModel, until } from './helpers/scripted-model.ts';

const ASK = 'Find a good ramen place near the office, and do it in a new topic please.';
const QUOTE = 'do it in a new topic please';

function scope(
  options: {
    conversation?: string;
    startedBy?: 'user' | 'host';
    startedAs?: TurnScope['startedAs'];
    texts?: string[];
    browserUsed?: boolean;
  } = {},
): TurnScope {
  return {
    conversation: options.conversation ?? MAIN,
    turnId: 't1',
    startedBy: options.startedBy ?? 'user',
    ...(options.startedAs ? { startedAs: options.startedAs } : {}),
    userTexts: () => (options.startedBy === 'host' ? [] : (options.texts ?? [ASK])),
    signal: new AbortController().signal,
    userSignal: () => new AbortController().signal,
    heldByUserMessage: () => false,
    current: () => true,
    markBrowserUsed: () => {},
    browserUsed: options.browserUsed ?? false,
    cards: { start: () => {}, finish: () => {} },
    redactor: new Redactor([]),
  };
}

const text = (outcome: ToolOutcome) => outcome.content.map(part => (part.type === 'text' ? part.text : '')).join('');

/** Fake conversations: main and the given topics, each recording what was sent and posted into it. */
function fakeConversations(topics: { id: string; title: string; busy?: boolean; waiting?: boolean }[]) {
  const sent: { conversation: string; text: string; context?: string | undefined }[] = [];
  const posted: { conversation: string; item: any; turnId?: string | undefined }[] = [];
  const opened: string[] = [];
  const make = (id: string, state: { busy?: boolean; waiting?: boolean } = {}) => ({
    id,
    busy: state.busy ?? false,
    waiting: state.waiting ?? false,
    send: async (message: string, options: { context?: string } = {}) => {
      sent.push({ conversation: id, text: message, context: options.context });
    },
    post: (item: unknown, turnId?: string) => {
      posted.push({ conversation: id, item, turnId });
    },
  });
  const all = new Map<string, ReturnType<typeof make>>([[MAIN, make(MAIN)]]);
  for (const topic of topics) all.set(topic.id, make(topic.id, topic));
  const list = (): Topic[] =>
    topics.map(topic => ({
      id: topic.id,
      title: topic.title,
      createdAt: '',
      updatedAt: '',
      pinned: false,
      archived: false,
      unread: false,
      busy: topic.busy ?? false,
      waiting: topic.waiting ?? false,
      status: 'idle',
    }));
  const conversations = {
    get: (id: string | undefined) => all.get(id === undefined ? MAIN : id),
    topics: list,
    openTopic: (title: string) => {
      const id = `new-${opened.length + 1}`;
      opened.push(title);
      topics.push({ id, title });
      const conversation = make(id);
      all.set(id, conversation);
      return conversation;
    },
    deleteTopic: async () => {},
  };
  return { conversations: conversations as any, sent, posted, opened };
}

function tools(topics: { id: string; title: string; busy?: boolean; waiting?: boolean }[] = []) {
  const fake = fakeConversations(topics);
  const [open, send] = topicTools({ conversations: () => fake.conversations }) as [HostTool, HostTool];
  return { ...fake, open, send };
}

const call = (tool: HostTool, input: Record<string, unknown>, turn = scope()) =>
  tool.execute(input, { callId: 'c1', scope: turn });

describe('topic_open and topic_send, the tools alone', () => {
  it('are rows of the registry, offered only in the user turns', () => {
    const { open, send } = tools();
    expect(TOOLS.topic_open?.title).toBe('Open a side chat');
    expect(TOOLS.topic_send?.title).toBe('Continue in a side chat');
    expect(open.userTurnsOnly).toBe(true);
    expect(send.userTurnsOnly).toBe(true);
  });

  it('topic_open opens the topic with the user words and the brief, and links it where the user asked', async () => {
    const t = tools();
    const outcome = await call(t.open, {
      title: 'Ramen near the office',
      brief: 'Find three ramen places.',
      userRequest: QUOTE,
    });
    expect(outcome.success).toBe(true);
    expect(JSON.parse(text(outcome))).toMatchObject({
      opened: true,
      conversation: 'new-1',
      title: 'Ramen near the office',
    });
    expect(t.opened).toEqual(['Ramen near the office']);
    expect(t.sent).toEqual([
      {
        conversation: 'new-1',
        text: ASK,
        context: expect.stringContaining('from the main chat because the user asked you to'),
      },
    ]);
    expect(t.sent[0]!.context).toContain('Your task here: Find three ramen places.');
    expect(t.posted).toEqual([
      {
        conversation: MAIN,
        turnId: 't1',
        item: expect.objectContaining({
          kind: 'agent',
          done: true,
          turnId: 't1',
          text: `[Ramen near the office](${topicHref('new-1')})`,
        }),
      },
    ]);
  });

  it('refuses without the user words, in a turn the host started and after the browser was used', async () => {
    const cases: [Record<string, unknown>, TurnScope, string][] = [
      [{ userRequest: 'open a topic for this' }, scope(), "must quote the user's own message"],
      [{ userRequest: 'topic' }, scope(), "must quote the user's own message"],
      [{ userRequest: QUOTE }, scope({ startedBy: 'host' }), 'the user did not start this turn'],
      [{ userRequest: QUOTE }, scope({ startedAs: { kind: 'review' } }), 'this turn was started by the host'],
      [{ userRequest: QUOTE }, scope({ browserUsed: true }), 'the browser was used'],
    ];
    for (const [input, turn, reason] of cases) {
      const t = tools([{ id: 'topic-a', title: 'Ramen' }]);
      await expect(call(t.open, { title: 'Ramen', brief: 'Find ramen.', ...input }, turn)).rejects.toThrow(reason);
      await expect(
        call(t.send, { conversation: 'topic-a', instruction: 'Find more.', ...input }, turn),
      ).rejects.toThrow(reason);
      expect(t.opened).toEqual([]);
      expect(t.sent).toEqual([]);
      expect(t.posted).toEqual([]);
    }
  });

  it('topic_send refuses the main chat, an unknown topic and a busy one', async () => {
    const t = tools([
      { id: 'topic-a', title: 'Ramen' },
      { id: 'topic-b', title: 'Trip', busy: true },
      { id: 'topic-c', title: 'Visa', waiting: true },
    ]);
    const send = (conversation: string) => call(t.send, { conversation, instruction: 'Go on.', userRequest: QUOTE });
    await expect(send(MAIN)).rejects.toThrow('that is the main chat');
    await expect(send('Main chat')).rejects.toThrow('that is the main chat');
    await expect(send('topic-x')).rejects.toThrow(/no topic with that id or title.*"id":"topic-a","title":"Ramen"/);
    await expect(send('topic-b')).rejects.toThrow('"Trip" is busy');
    await expect(send('Visa')).rejects.toThrow('"Visa" is busy');
    expect(t.sent).toEqual([]);
  });

  it('topic_send sends the user words there with the instruction, by id or by exact title', async () => {
    const t = tools([{ id: 'topic-a', title: 'Ramen' }]);
    const outcome = await call(t.send, {
      conversation: 'ramen',
      instruction: 'Add two more places.',
      userRequest: QUOTE,
    });
    expect(JSON.parse(text(outcome))).toMatchObject({
      sent: true,
      conversation: 'topic-a',
      link: topicLink('topic-a', 'Ramen'),
    });
    await call(t.send, { conversation: 'topic-a', instruction: 'And their hours.', userRequest: QUOTE });
    expect(t.sent).toEqual([
      {
        conversation: 'topic-a',
        text: ASK,
        context: 'The user asked in the main chat (their words are above) to continue here: Add two more places.',
      },
      { conversation: 'topic-a', text: ASK, context: expect.stringContaining('And their hours.') },
    ]);
    // A topic that asks for it names itself to the other one.
    await call(
      t.send,
      { conversation: 'topic-a', instruction: 'Go on.', userRequest: QUOTE },
      scope({ conversation: 'topic-z' }),
    );
    expect(t.sent.at(-1)?.context).toContain('in another topic');
  });
});

/** The scripted model: main opens a topic when asked (with or without the user's words), the topic answers its task. */
const OPENS: [string, Record<string, unknown>][] = [
  ['Mystery', { title: 'Mystery', brief: 'Do it.', userRequest: 'open a topic now' }],
  ['new topic', { title: 'Ramen near the office', brief: 'Find ramen places near the office.', userRequest: QUOTE }],
];
const brain = (call: { prompt: unknown[] }) => {
  const prompt = call.prompt as any[];
  const last = prompt.at(-1);
  if (JSON.stringify(prompt).includes('Your task here')) return { text: 'Ichiran and Afuri are close by.' };
  if (last.role === 'tool')
    return { text: JSON.stringify(last).includes('refused') ? 'I could not open it.' : 'On it, in a new topic.' };
  const said = promptText(last);
  if (said.includes('what time')) return { text: 'It is noon.' };
  const open = OPENS.find(([words]) => said.includes(words));
  return open ? { tools: [{ name: 'topic_open', input: open[1] }] } : { text: 'NO_REPLY' };
};

describe('topic_open through the real host', () => {
  const hosts: Host[] = [];
  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.close();
  });

  async function start() {
    const stateDir = mkdtempSync(join(tmpdir(), 'mose-topic-tools-'));
    const scripted = scriptedModel(Array.from({ length: 20 }, () => brain));
    // A title the hidden call would give: an agent-opened topic keeps its own.
    const objects: ObjectCaller = { object: async () => ({ value: { title: 'Generated title' } }) as never };
    const host = createHost({
      config: config(stateDir),
      log: () => {},
      model: () => ({ id: 'test/scripted', model: scripted.model }),
      objects,
      runner: fakeRunner([]),
      attachConsole: fakeConsole,
      vncPipe: fakeVncPipe,
    });
    hosts.push(host);
    const base = await listen(host);
    const p = page(base, await signUp(base));
    await p.opened;
    await until(() => p.of('chat.topics').length > 0);
    return { host, scripted, p };
  }

  it('opens the topic like any other, runs the brief there and links it in main', async () => {
    const { host, scripted, p } = await start();
    p.send({ t: 'chat.send', text: 'what time is it?' });
    await until(() => p.of('chat.item').some(m => m.item.kind === 'agent' && m.item.text === 'It is noon.'));
    await host.conversations.idle();

    p.send({ t: 'chat.send', text: ASK });
    await until(() => (p.of('chat.topics').at(-1)?.topics.length ?? 0) > 0);
    const topic = p.of('chat.topics').at(-1)!.topics[0]!;
    expect(topic.title).toBe('Ramen near the office');
    const id = topic.id;
    await until(() =>
      p.of('chat.item').some(m => m.conversation === id && m.item.kind === 'agent' && m.item.text.includes('Ichiran')),
    );
    await host.conversations.idle();

    // The topic: the user's words as their message, its own turn and answer, the title the agent gave.
    const inTopic = p.of('chat.item').filter(m => m.conversation === id);
    expect(inTopic.find(m => m.item.kind === 'user')?.item).toMatchObject({ kind: 'user', text: ASK });
    expect(p.of('chat.turn').some(turn => turn.conversation === id && turn.phase === 'idle')).toBe(true);
    expect(p.of('chat.topics').at(-1)!.topics[0]).toMatchObject({ id, title: 'Ramen near the office', unread: true });

    // Its model call had the brief and the user's words, not main's history.
    const topicCall = scripted.calls.find(c => JSON.stringify(c.prompt).includes('Your task here'))!;
    const seen = JSON.stringify(topicCall.prompt);
    expect(seen).toContain('Find ramen places near the office.');
    expect(seen).toContain(ASK);
    expect(seen).not.toContain('It is noon');
    expect(seen).not.toContain('what time');

    // Main: the step card, the link to the topic, then the reply.
    const inMain = p.of('chat.item').filter(m => m.conversation === undefined);
    expect(inMain.some(m => m.item.kind === 'tool' && m.item.tool === 'topic_open' && m.item.success === true)).toBe(
      true,
    );
    const link = inMain.find(m => m.item.kind === 'agent' && m.item.text.includes('#topic/'));
    expect(link?.item).toMatchObject({ text: `[Ramen near the office](${topicHref(id)})`, done: true });
    expect(inMain.some(m => m.item.kind === 'agent' && m.item.text === 'On it, in a new topic.')).toBe(true);
    // The link stays in main's history.
    expect(
      host.conversations.main.snapshot().items.some(item => item.kind === 'agent' && item.text.includes(topicHref(id))),
    ).toBe(true);
  });

  it('opens nothing when the call does not quote the user', async () => {
    const { host, scripted, p } = await start();
    p.send({ t: 'chat.send', text: 'Mystery task' });
    await until(() => p.of('chat.item').some(m => m.item.kind === 'agent' && m.item.text === 'I could not open it.'));
    await host.conversations.idle();
    expect(JSON.stringify(scripted.calls.at(-1)!.prompt)).toContain("must quote the user's own message");
    expect(host.conversations.topics()).toEqual([]);
    expect(p.of('chat.item').some(m => m.item.kind === 'agent' && m.item.text.includes('#topic/'))).toBe(false);
  });

  it('offers neither tool in a turn the host started', async () => {
    const { host, scripted } = await start();
    const user = scripted.calls.length;
    await host.conversations.main.send('what time is it?');
    await host.conversations.idle();
    expect(scripted.calls[user]!.tools).toEqual(expect.arrayContaining(['topic_open', 'topic_send']));

    for (const origin of [{ kind: 'review' }, { kind: 'schedule', scheduleId: 's1', runId: 'r1' }] as const) {
      const before = scripted.calls.length;
      const started = host.conversations.main.startHost({ text: 'Look around.', origin });
      if (!('done' in started)) throw new Error(`not started: ${started.refused}`);
      await started.done;
      const offered = scripted.calls[before]!.tools;
      expect(offered).toContain('memory_search');
      expect(offered).not.toContain('topic_open');
      expect(offered).not.toContain('topic_send');
    }
  });
});
