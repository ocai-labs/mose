// Topics over one transcript, without a real model: the browser shared first come first served between topics, the
// cap on topic turns running at once (and its line), unread and history across a host restart, crash recovery per
// conversation (a turn that waited for a slot waits again), generated titles (the first turn's Activity row shows the
// name once it is given), and the list the pages get.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AgentBrowser } from '../../src/browser/agent-browser.ts';
import type { RunnerResult } from '../../src/browser/runner-client.ts';
import { browserTools } from '../../src/browser/tools.ts';
import { TranscriptStore } from '../../src/chat/transcript.ts';
import type { ObjectCaller } from '../../src/model/object.ts';
import { FeedLog } from '../../src/review/feed.ts';
import { type FakeCall, fakeRunner } from './helpers/fake-box.ts';
import { conversationsHarness, slowTool } from './helpers/harness.ts';
import { deferred, promptText, until } from './helpers/scripted-model.ts';

const ok = (text: string): RunnerResult => ({ success: true, content: [{ type: 'text', text }] });

/** Answers by what the conversation is about, so topics running at once may call the model in any order. */
const brain = (call: { prompt: unknown[] }) => {
  const last = call.prompt.at(-1) as any;
  if (last.role === 'tool') return { text: 'Done with the page.' };
  const text = promptText(last);
  for (const name of ['alpha', 'beta'])
    if (text.includes(name))
      return { tools: [{ name: 'browser_navigate', input: { url: `https://${name}.example/` } }] };
  return { text: `Answer to ${text.split(' <context>')[0]}` };
};
const brains = () => Array.from({ length: 40 }, () => brain);

/** Conversations sharing one AgentBrowser over a fake runner, wired as app.ts wires them. */
function browserTopics(
  answers: (RunnerResult | ((call: FakeCall, signal?: AbortSignal) => Promise<RunnerResult> | RunnerResult))[],
  {
    script = brains(),
    maxTopicTurns,
    ...options
  }: { leaseTimeoutMs?: number; maxTopicTurns?: number; script?: ReturnType<typeof brains> } = {},
) {
  const runner = fakeRunner(answers);
  let h!: ReturnType<typeof conversationsHarness>;
  const browser = new AgentBrowser({
    runner,
    onWait: (conversation, wait) => h.conversations.get(conversation)?.browserWait(wait),
    notice: (conversation, text) => h.conversations.get(conversation)?.notice(text),
    holder: () => 'agent',
    title: conversation => h.store.conversation(conversation)?.title ?? conversation,
    ...options,
  });
  h = conversationsHarness(script, {
    wiring: conversation => ({
      tools: () => browserTools(browser, runner.tools),
      browserWaiting: () => browser.waitingIn(conversation) !== undefined,
      userReply: () => browser.userReply(conversation),
      releaseBrowser: turn => browser.turnEnded({ conversation, turn }),
      queued: () => browser.letGo(conversation),
    }),
    forgotten: conversation => browser.forget(conversation),
    ...(maxTopicTurns ? { maxTopicTurns } : {}),
  });
  return { ...h, runner, browser };
}

async function topic(h: { conversations: ReturnType<typeof conversationsHarness>['conversations'] }, text: string) {
  const conversation = h.conversations.createTopic(text);
  await conversation.send(text);
  return conversation;
}

describe('two topics that both need the browser', () => {
  it('run one after the other: the second waits until the first turn ends', async () => {
    const gate = deferred();
    let alphaRunning: boolean | undefined;
    const t = browserTopics([
      async () => {
        await gate.promise;
        return ok('{"title":"Alpha"}');
      },
      () => {
        alphaRunning = alpha.running;
        return ok('{"title":"Beta"}');
      },
    ]);
    const alpha = await topic(t, 'alpha task');
    await until(() => t.runner.calls.length === 1);
    const beta = await topic(t, 'beta task');
    await until(() => beta.turn.phase === 'working');
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(t.runner.calls).toHaveLength(1);
    gate.resolve();
    await t.conversations.idle();
    expect(t.runner.calls.map(call => call.args)).toEqual([
      { url: 'https://alpha.example/' },
      { url: 'https://beta.example/' },
    ]);
    expect(alphaRunning).toBe(false);
    expect(beta.turn.last?.outcome).toBe('completed');
  });

  it('tell the one that waited past the timeout which conversation has the browser', async () => {
    const t = browserTopics(
      [
        (_call, signal) =>
          new Promise(resolve => signal?.addEventListener('abort', () => resolve(ok('stopped')), { once: true })),
      ],
      { leaseTimeoutMs: 40 },
    );
    const alpha = await topic(t, 'alpha task');
    await until(() => t.runner.calls.length === 1);
    const beta = await topic(t, 'beta task');
    await beta.idle();
    const tool = t.store
      .forConversation(beta.id)
      .messages()
      .find(message => message.role === 'tool');
    expect(JSON.stringify(tool)).toContain(
      'The browser is in use by “alpha task”. Try again later or work on something else.',
    );
    expect(t.runner.calls).toHaveLength(1);
    await alpha.interrupt();
  });
});

describe('the browser waiting for the user in a topic', () => {
  it('blocks only that topic, and its handback resumes that topic', async () => {
    const t = browserTopics([
      () => ({ success: false, content: [{ type: 'text', text: 'Sign-in form' }], needsUser: 'login_required' }),
      () => ok('{"title":"Inbox"}'),
    ]);
    const alpha = await topic(t, 'alpha task');
    await t.conversations.idle();
    expect(alpha.turn.pending).toMatchObject({ kind: 'browser', reason: 'login_required' });
    expect(t.browser.waitingConversation).toBe(alpha.id);
    expect(t.topics()[0]).toMatchObject({ id: alpha.id, waiting: true, status: 'needs_user' });
    // Main is not blocked: its turn keeps the browser tools and shows no wait.
    await t.conversations.main.send('hello main');
    await t.conversations.main.idle();
    expect(t.conversations.main.turn.pending).toBeUndefined();
    expect(t.scripted.calls.at(-1)!.tools).toContain('browser_navigate');
    // The handback goes to the topic, as app.ts does it.
    const resumed = await t.browser.handBack();
    expect(resumed).toBe(alpha.id);
    t.conversations.get(resumed)!.resumeAfterHandback('The user handed control back.');
    await t.conversations.idle();
    expect(alpha.turn.pending).toBeUndefined();
    expect(t.topics()[0]).toMatchObject({ id: alpha.id, waiting: false, status: 'done' });
    expect(t.runner.resumes()).toBe(1);
    // Main ran one turn (its own message); the resumed one ran in the topic.
    const mainTurns = t.sent.filter(m => m.t === 'chat.turn' && !('conversation' in m) && m.phase === 'preparing');
    expect(mainTurns).toHaveLength(1);
    expect(promptText(t.store.forConversation(alpha.id).messages().at(-2))).toContain('handed control back');
  });
});

describe('a topic deleted while the browser waits in it', () => {
  const signIn: RunnerResult = {
    success: false,
    content: [{ type: 'text', text: 'Sign-in form' }],
    needsUser: 'login_required',
  };

  it('resumes the runner, so the next conversation does not inherit the wait', async () => {
    const t = browserTopics([signIn]);
    const alpha = await topic(t, 'alpha task');
    await t.conversations.idle();
    expect(t.browser.waitingConversation).toBe(alpha.id);
    await t.conversations.deleteTopic(alpha.id);
    await until(() => t.runner.resumes() === 1);
    expect(t.browser.waitingConversation).toBeUndefined();
    expect(t.browser.owner).toBeUndefined();
    expect(t.browser.needsHandBack).toBe(false);
  });

  it('starts no turn when it is deleted while its message hands the browser back', async () => {
    const handback = deferred<boolean>();
    const h = conversationsHarness(brains(), {
      wiring: () => ({ browserWaiting: () => true, userReply: () => handback.promise }),
    });
    const t = h.conversations.createTopic('hello');
    const sending = t.send('hello');
    await h.conversations.deleteTopic(t.id);
    handback.resolve(true);
    await expect(sending).rejects.toThrow(/closed/);
    expect(t.busy).toBe(false);
    expect(h.scripted.calls).toHaveLength(0);
    expect(h.store.forConversation(t.id).page().items).toEqual([]);
    expect(h.store.forConversation(t.id).pending()).toEqual([]);
  });
});

describe('a handback whose turn has to wait for a slot', () => {
  it('lets the browser go meanwhile, so other turns are not kept waiting for it', async () => {
    const hold = deferred();
    const script = Array.from(
      { length: 40 },
      () => (call: { prompt: unknown[] }) =>
        promptText(call.prompt.at(-1)).startsWith('hold') ? { gate: hold.promise, text: 'held' } : brain(call),
    );
    const t = browserTopics(
      [
        { success: false, content: [{ type: 'text', text: 'Sign-in form' }], needsUser: 'login_required' },
        ok('{"title":"Beta"}'),
      ],
      { script, maxTopicTurns: 1, leaseTimeoutMs: 200 },
    );
    const alpha = await topic(t, 'alpha task');
    await t.conversations.idle();
    expect(t.browser.owner).toBe(alpha.id);
    // Another topic takes the only slot; then the user hands the browser back to alpha, whose turn must wait.
    const holder = await topic(t, 'hold the slot');
    await until(() => holder.running);
    expect(await t.browser.handBack()).toBe(alpha.id);
    alpha.resumeAfterHandback('The user handed control back.');
    expect(alpha.busy && !alpha.running).toBe(true);
    expect(t.browser.owner).toBeUndefined();
    // Main's browser call goes through at once instead of timing out behind alpha.
    await t.conversations.main.send('beta task');
    await t.conversations.main.idle();
    expect(t.runner.calls.map(call => call.args)).toEqual([
      { url: 'https://alpha.example/' },
      { url: 'https://beta.example/' },
    ]);
    expect(JSON.stringify(t.store.forConversation('main').messages())).not.toContain('in use by');
    hold.resolve();
    await t.conversations.idle();
    expect(alpha.turn.last?.outcome).toBe('completed');
  });
});

describe('the cap on topic turns', () => {
  it('queues a turn past the cap durably, and runs it when a slot frees', async () => {
    const release = deferred();
    const h = conversationsHarness(
      [{ tools: [{ name: 'slow', input: {} }] }, { text: 'first done' }, { text: 'second done' }],
      { maxTopicTurns: 1, tools: [slowTool('slow', release.promise)] },
    );
    const first = await topic(h, 'first');
    await until(() => first.turn.phase === 'working');
    const second = await topic(h, 'second');
    expect(second.running).toBe(false);
    expect(second.busy).toBe(true);
    expect(h.store.forConversation(second.id).pending()).toHaveLength(1);
    expect(h.topics().map(item => item.busy)).toEqual([true, true]);
    // Main is not capped.
    await h.conversations.main.send('main too');
    await until(() => h.conversations.main.running);
    release.resolve();
    await h.conversations.idle();
    expect(second.turn.last?.outcome).toBe('completed');
    expect(h.store.forConversation(second.id).pending()).toEqual([]);
    expect(h.topics().map(item => item.busy)).toEqual([false, false]);
  });

  it('takes a stopped queued turn out of the line, and lets Stop and send keep its own slot', async () => {
    const hold = deferred();
    const script = (call: { prompt: unknown[] }) =>
      promptText(call.prompt.at(-1)).startsWith('hold') ? { gate: hold.promise, text: 'held' } : brain(call);
    const h = conversationsHarness(
      Array.from({ length: 20 }, () => script),
      { maxTopicTurns: 1 },
    );
    const a = await topic(h, 'hold the slot');
    await until(() => a.running);
    const b = await topic(h, 'b first');
    await b.interrupt();
    expect(b.busy).toBe(false);
    const c = await topic(h, 'c first');
    // b asks again: it is behind c now, not where its stopped turn was.
    await b.send('b again');
    // Stop and send in a: its follow-up runs at once on a's slot, ahead of c and b.
    await a.send('a follow-up', { stop: true });
    await h.conversations.idle();
    expect([b, c].map(topic => topic.turn.last?.outcome)).toEqual(['completed', 'completed']);
    const asked = h.scripted.calls.map(call => promptText(call.prompt.at(-1)).split(' <context>')[0]);
    expect(asked).toEqual(['hold the slot', 'a follow-up', 'c first', 'b again']);
  });

  it('frees the slot when a turn cannot start', async () => {
    const h = conversationsHarness(brains(), { maxTopicTurns: 1 });
    const first = h.conversations.createTopic('first');
    const beginTurn = h.store.beginTurn.bind(h.store);
    let fail = true;
    h.store.beginTurn = (...args) => {
      if (fail) {
        fail = false;
        throw new Error('disk full');
      }
      beginTurn(...args);
    };
    await expect(first.send('first')).rejects.toThrow('disk full');
    const second = await topic(h, 'second');
    await h.conversations.idle();
    expect(second.turn.last?.outcome).toBe('completed');
  });
});

describe('a host restart', () => {
  it('runs a topic turn that was waiting for a slot when the host stopped', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'mose-topics-')), 'transcript.db');
    const script = (call: { prompt: unknown[] }) =>
      promptText(call.prompt.at(-1)).startsWith('long') ? { tools: [{ name: 'slow', input: {} }] } : brain(call);
    const h = conversationsHarness(
      Array.from({ length: 10 }, () => script),
      { file, maxTopicTurns: 1, tools: [slowTool('slow', new Promise(() => {}))] },
    );
    const first = await topic(h, 'long task');
    await until(() => first.turn.phase === 'working');
    const second = await topic(h, 'second question');
    expect(second.running).toBe(false);
    expect(h.store.forConversation(second.id).pending()).toHaveLength(1);
    // The process "dies" here. A new host opens the same file.
    const again = conversationsHarness(brains(), { store: new TranscriptStore(file), maxTopicTurns: 1 });
    await again.conversations.idle();
    const store = again.store.forConversation(second.id);
    expect(store.pending()).toEqual([]);
    expect(again.conversations.get(second.id)!.turn.last?.outcome).toBe('completed');
    expect(
      store
        .page()
        .items.filter(item => item.kind === 'agent')
        .map(item => (item as { text: string }).text),
    ).toEqual(['Answer to second question']);
    // The turn that ran was cut off as before.
    expect(again.conversations.get(first.id)!.turn.last).toMatchObject({ outcome: 'failed' });
  });

  it('keeps every topic’s history and unread mark, and closes each one’s cut-off turn', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'mose-topics-')), 'transcript.db');
    const script = (call: { prompt: unknown[] }) => {
      const text = promptText(call.prompt.at(-1));
      if (text.startsWith('long')) return { tools: [{ name: 'slow', input: {} }] };
      if (text.startsWith('a steer')) return { gate: new Promise(() => {}) };
      return brain(call);
    };
    const h = conversationsHarness(
      Array.from({ length: 20 }, () => script),
      { file, tools: [slowTool('slow', new Promise(() => {}))] },
    );
    const a = await topic(h, 'question A');
    const b = await topic(h, 'question B');
    await h.conversations.idle();
    h.conversations.markRead(b.id);
    for (const conversation of [a, b]) {
      await conversation.send(`long task in ${conversation.id}`);
      await until(() => conversation.turn.phase === 'working');
      await conversation.send('a steer that never arrives');
      // The steer reached a model call that never ends; the model never answers it.
      await until(
        () =>
          h.scripted.calls.filter(c => promptText(c.prompt.at(-1)).startsWith('a steer')).length ===
          (conversation === a ? 1 : 2),
      );
    }
    // The process "dies" here. A new host opens the same file.
    const again = conversationsHarness([{ text: 'Continuing' }], { store: new TranscriptStore(file) });
    const topics = again.conversations.topics();
    // B had been read, but its cut-off turn is news the user has not seen: both are unread now.
    expect(Object.fromEntries(topics.map(item => [item.title, item.unread]))).toEqual({
      'question A': true,
      'question B': true,
    });
    for (const id of [a.id, b.id]) {
      const store = again.store.forConversation(id);
      expect(again.conversations.get(id)!.turn).toMatchObject({ phase: 'idle', last: { outcome: 'failed' } });
      expect(store.runningTurns()).toEqual([]);
      expect(store.pending()).toEqual([]);
      const items = store.page().items;
      expect(items.filter(item => item.kind === 'user').map(item => (item as { text: string }).text)).toEqual([
        id === a.id ? 'question A' : 'question B',
        `long task in ${id}`,
        'a steer that never arrives',
      ]);
      expect(items.at(-1)).toMatchObject({ kind: 'notice', text: expect.stringContaining('restarted') });
      expect(store.messages().map(m => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'tool', 'user']);
    }
    // Main had nothing running: no notice there.
    expect(again.conversations.main.snapshot().items).toEqual([]);
  });
});

describe('a topic', () => {
  it('is titled by its first message, then by the hidden title call after its first turn', async () => {
    const prompts: string[] = [];
    const objects: ObjectCaller = {
      object: async call => {
        prompts.push(call.prompt);
        expect(call.role).toBe('background');
        return { value: { title: '"Kyoto trip in spring."' } } as never;
      },
    };
    const h = conversationsHarness(brains(), { objects });
    const trip = h.conversations.createTopic('  please plan a trip\nto Kyoto next spring ');
    expect(h.topics()[0]).toMatchObject({ id: trip.id, title: 'please plan a trip to Kyoto next spring' });
    await trip.send('please plan a trip to Kyoto next spring');
    await h.conversations.idle();
    await until(() => h.topics()[0]?.title === 'Kyoto trip in spring');
    expect(prompts[0]).toContain('please plan a trip to Kyoto next spring');
    expect(prompts[0]).toContain('Answer to please plan a trip');
    // Only after the first turn.
    await trip.send('and Osaka');
    await h.conversations.idle();
    expect(prompts).toHaveLength(1);
  });

  it("has its first turn's Activity row show its name once named, and a rename later (as app.ts wires the feed)", async () => {
    const objects: ObjectCaller = { object: async () => ({ value: { title: 'Kyoto trip' } }) as never };
    const store = new TranscriptStore(':memory:');
    let h!: ReturnType<typeof conversationsHarness>;
    const feed = new FeedLog({
      repo: store,
      isTopic: id => h.conversations.get(id) !== undefined && id !== h.conversations.main.id,
      title: id => store.conversation(id)?.title || 'Main chat',
      changed: () => {},
      log: () => {},
    });
    const renamed: string[] = [];
    h = conversationsHarness(brains(), {
      objects,
      store,
      wiring: conversation => ({ turnEnded: (turnId, info) => feed.turnEnded(conversation, turnId, info) }),
      renamed: id => {
        renamed.push(id);
        feed.renamed(id);
      },
    });
    const trip = await topic(h, 'please plan a trip to Kyoto next spring');
    await h.conversations.idle();
    await until(() => renamed.length === 1);
    expect(renamed).toEqual([trip.id]);
    expect(feed.view()[0]?.title).toBe('Kyoto trip · please plan a trip to Kyoto next spring');
    h.conversations.updateTopic(trip.id, { pinned: true });
    h.conversations.updateTopic(trip.id, { title: 'Spring in Kyoto' });
    expect(renamed).toEqual([trip.id, trip.id]);
    expect(feed.view()[0]?.title).toBe('Spring in Kyoto · please plan a trip to Kyoto next spring');
  });

  it('is not named when it is deleted during its first turn', async () => {
    let calls = 0;
    const objects: ObjectCaller = {
      object: async () => {
        calls++;
        return { value: { title: 'Generated' } as never };
      },
    };
    const hold = deferred();
    const h = conversationsHarness([{ gate: hold.promise, text: 'late' }], { objects });
    const t = await topic(h, 'something');
    await until(() => t.running);
    await h.conversations.deleteTopic(t.id);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(calls).toBe(0);
  });

  it('is unread after a failed turn, as after an answer', async () => {
    const h = conversationsHarness([{ text: 'fine' }, { error: new Error('provider down') }]);
    const t = await topic(h, 'hello');
    await h.conversations.idle();
    h.conversations.markRead(t.id);
    expect(h.topics()[0]!.unread).toBe(false);
    await t.send('again');
    await h.conversations.idle();
    expect(t.turn.last?.outcome).toBe('failed');
    expect(h.topics()[0]!.unread).toBe(true);
  });

  it('keeps a title the user gave it while the title call ran', async () => {
    const answer = deferred();
    const objects: ObjectCaller = {
      object: async () => {
        await answer.promise;
        return { value: { title: 'Generated' } as never };
      },
    };
    const h = conversationsHarness(brains(), { objects });
    const t = await topic(h, 'something');
    await h.conversations.idle();
    h.conversations.updateTopic(t.id, { title: 'Mine', pinned: true });
    answer.resolve();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(h.topics()[0]).toMatchObject({ title: 'Mine', pinned: true });
  });

  it('is seen when the user opens it or sends into it (never main), even when it was not unread', async () => {
    const seen: string[] = [];
    const h = conversationsHarness(brains(), { seen: id => seen.push(id) });
    const t = await topic(h, 'hello');
    // The first message (topic.create's path) is a send into the topic.
    expect(seen).toEqual([t.id]);
    await h.conversations.idle();
    expect(seen).toEqual([t.id]); // the answer landing is not the user seeing it
    h.conversations.markRead(t.id);
    h.conversations.markRead(t.id); // already read: still seen
    expect(seen).toEqual([t.id, t.id, t.id]);
    await t.send('again'); // chat.send's path
    await h.conversations.idle();
    expect(seen).toEqual([t.id, t.id, t.id, t.id]);
    await h.conversations.main.send('in main');
    await h.conversations.idle();
    expect(() => h.conversations.markRead('main')).toThrow(/main chat/);
    expect(seen).toHaveLength(4);
  });

  it('still marks read and sends when seen fails', async () => {
    const logs: string[] = [];
    const h = conversationsHarness(brains(), {
      seen: () => {
        throw new Error('feed broken');
      },
      log: line => logs.push(line),
    });
    const t = await topic(h, 'hello');
    await h.conversations.idle();
    expect(h.topics()[0]!.unread).toBe(true);
    h.conversations.markRead(t.id);
    expect(h.topics()[0]!.unread).toBe(false);
    expect(logs.filter(line => line.includes('feed broken'))).toHaveLength(2);
  });

  it('is unread when an answer lands, read once marked, and gone with its history when deleted', async () => {
    const h = conversationsHarness(brains());
    const t = await topic(h, 'hello');
    await h.conversations.idle();
    expect(h.topics()[0]).toMatchObject({ unread: true, busy: false });
    expect(h.of('chat.item').every(m => m.conversation === t.id)).toBe(true);
    h.conversations.markRead(t.id);
    expect(h.topics()[0]!.unread).toBe(false);
    await expect(h.conversations.deleteTopic('main')).rejects.toThrow(/main chat/);
    await h.conversations.deleteTopic(t.id);
    expect(h.topics()).toEqual([]);
    expect(h.store.forConversation(t.id).page().items).toEqual([]);
    expect(h.store.forConversation(t.id).messages()).toEqual([]);
  });
});

describe("a topic's status", () => {
  it('is idle when made, running while a turn runs, and done once it answers', async () => {
    const gate = deferred();
    const h = conversationsHarness([{ text: 'Found three flights.', gate: gate.promise }]);
    const t = h.conversations.createTopic('find flights');
    expect(h.topics()[0]).toMatchObject({ id: t.id, status: 'idle' });
    await t.send('find flights');
    await until(() => h.topics()[0]?.status === 'running');
    gate.resolve();
    await h.conversations.idle();
    expect(h.topics()[0]).toMatchObject({ status: 'done', busy: false });
    // Each status went to pages with the topic list.
    const sent = h.of('chat.topics').map(m => m.topics[0]?.status);
    expect(sent).toContain('running');
    expect(sent.at(-1)).toBe('done');
  });

  it('says a failed turn failed and a stopped one is blocked', async () => {
    const gate = deferred();
    const h = conversationsHarness([
      { text: 'All set.' },
      { error: new Error('provider down') },
      { text: 'never', gate: gate.promise },
    ]);
    const t = await topic(h, 'hello');
    await h.conversations.idle();
    expect(h.topics()[0]!.status).toBe('done');
    await t.send('again');
    await h.conversations.idle();
    expect(h.topics()[0]!.status).toBe('failed');
    await t.send('once more');
    await until(() => h.scripted.calls.length === 3);
    await t.interrupt();
    await h.conversations.idle();
    expect(h.topics()[0]!.status).toBe('blocked');
  });

  it('is archived once archived, and idle for a topic no turn has ended in', async () => {
    const store = new TranscriptStore(':memory:');
    store.createTopic('old', 'An older topic');
    const h = conversationsHarness([{ text: 'Done.' }], { store });
    h.conversations.topicsChanged();
    expect(h.topics()[0]).toMatchObject({ id: 'old', status: 'idle' });
    h.conversations.updateTopic('old', { archived: true });
    expect(h.topics()[0]!.status).toBe('archived');
  });
});
