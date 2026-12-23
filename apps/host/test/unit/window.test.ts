// Context windows without a model: when a conversation rotates, what the model is sent
// after it, that a steered message never rotates, that a host turn rotates only for the hard threshold or the fuse and
// a dropped one leaves the window's usage as it was, that a turn waits for the summary when none is ready, and that the
// window survives a restart while pages keep the whole history.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ChatItem, MAIN, MAX_WINDOW_SUMMARY } from '@mose/protocol';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { storedContextUse } from '../../src/chat/context-use.ts';
import { FALLBACK_SUMMARY, HANDOFF_INTRO } from '../../src/chat/handoff.ts';
import { TranscriptStore } from '../../src/chat/transcript.ts';
import type { TurnResult, TurnRun } from '../../src/chat/turn-runner.ts';
import {
  ConversationWindow,
  conversationWindow,
  type Flushed,
  SUMMARY_CHARS,
  TIDYING,
  type TurnWindow,
  WINDOW_KEY,
  WINDOW_PROMPT_KEY,
  type WindowCheckpoints,
  type WindowHost,
  type WindowOptions,
  type WindowState,
} from '../../src/chat/window.ts';
import { localDate } from '../../src/shared/time.ts';
import type { HostTool, TurnScope } from '../../src/tools/host-tool.ts';
import { conversationsHarness, harness, slowTool } from './helpers/harness.ts';
import { deferred, promptText, until } from './helpers/scripted-model.ts';

/** What a fake flush answers: the summary (and `at`, `throughSeq`) it gives, or undefined for none. */
type Answer = Partial<Flushed> | undefined;
type Harness = ReturnType<typeof harness>;

const SUMMARY = 'They planned a trip to Kyoto in April and picked the hotel.';
const noJournal = { read: () => '' };

/**
 * Checkpoints without a model: each flush answers `answer()`, covering through `fake.through()` (everything unless a
 * test says otherwise), and tells every listener, as memory/checkpoint.ts does. `emit`: a flush someone else started.
 */
function checkpoints(answer: () => Promise<Answer> = async () => ({})) {
  const flushes: string[] = [];
  const started: number[] = [];
  const signals: AbortSignal[] = [];
  const listeners = new Set<(conversation: string, result: Flushed) => void>();
  const fake = { through: () => Number.MAX_SAFE_INTEGER };
  const emit = (conversation: string, result: Flushed) => {
    for (const listener of listeners) listener(conversation, result);
  };
  const value: WindowCheckpoints = {
    flush: async (conversation, { signal }) => {
      flushes.push(conversation);
      signals.push(signal);
      const answered = await answer();
      if (!answered) return undefined;
      const result: Flushed = {
        summary: SUMMARY,
        at: new Date().toISOString(),
        throughSeq: fake.through(),
        ...answered,
      };
      emit(conversation, result);
      return result;
    },
    onFlushed: listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    windowStarted: (_conversation, startSeq) => {
      started.push(startSeq);
    },
  };
  return { value, flushes, started, signals, fake, emit, listeners };
}

const windowItems = (h: Harness) =>
  h.store
    .page(undefined, 1000)
    .items.filter((item): item is Extract<ChatItem, { kind: 'window' }> => item.kind === 'window');
const stored = (h: Harness) => h.store.getJson<WindowState>(WINDOW_KEY)!;
const texts = (messages: readonly unknown[]) => messages.map(message => promptText(message));

/** Turns without a model: each answers with one step that reports `tokens` input tokens and `dropped` messages. */
function fakeRun(plan: (turn: number) => { tokens?: number; dropped?: number } = () => ({})) {
  const runs: TurnRun[] = [];
  const run = async (turn: TurnRun): Promise<TurnResult> => {
    runs.push(turn);
    const { tokens, dropped = 0 } = plan(runs.length);
    const text = `answer ${runs.length}`;
    turn.events.stepStarted();
    turn.events.textDelta(text);
    turn.events.textEnd();
    turn.events.persist([{ role: 'assistant', content: text }]);
    turn.events.stepEnded({ toolCalls: false, inputTokens: tokens, droppedMessages: dropped });
    return { outcome: 'completed' };
  };
  return { run, runs };
}

async function say(h: Harness, text: string) {
  await h.conversation.send(text);
  await h.conversation.idle();
}

describe('a context window', () => {
  it('at 50% with nothing prepared, waits for the summary, then sends prompt, handoff and tail', async () => {
    const gate = deferred<Answer>();
    const cp = checkpoints(() => gate.promise);
    let core = 'prompt v1';
    const today = localDate();
    const yesterday = localDate(Date.now() - 86_400_000);
    const days: Record<string, string> = {
      [today]: `## 09:00–09:10 · Main chat\n\nOlder entry today\n\n## 10:00–10:20 · Main chat\n\n${SUMMARY}\n\nNewer entry today`,
      [yesterday]: '## 18:00–18:30 · Main chat\n\nYesterday entry',
    };
    const h = harness([{ text: 'Hello' }, { text: 'Second answer' }], {
      instructions: () => core,
      window: conversationWindow({
        contextWindow: 200,
        checkpoints: cp.value,
        journal: { read: date => days[date] ?? '' },
      }),
    });
    await say(h, 'first');
    // 100 of 200 tokens when the turn ended: the summary starts between turns.
    expect(cp.flushes).toEqual([MAIN]);
    core = 'prompt v2';
    await h.conversation.send('second');
    expect(h.conversation.turn).toMatchObject({ phase: 'preparing', activity: { text: TIDYING } });
    // The message waits as pending (like a queued turn); the model is not called yet.
    expect(h.store.pending()).toHaveLength(1);
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(h.scripted.calls).toHaveLength(1);
    gate.resolve({});
    await until(() => h.scripted.calls.length === 2);
    await h.conversation.idle();

    const prompt = h.scripted.calls[1]!.prompt;
    // The prompt is refrozen for the new window; the first turn had it as it was then.
    expect(h.scripted.calls[0]!.prompt[0]).toMatchObject({ role: 'system', content: 'prompt v1' });
    expect(prompt[0]).toMatchObject({ role: 'system', content: 'prompt v2' });
    expect(prompt.map(message => message.role)).toEqual(['system', 'user', 'user', 'assistant', 'user']);
    const handoff = promptText(prompt[1]);
    expect(handoff.startsWith(HANDOFF_INTRO)).toBe(true);
    // The summary, then today's journal newest first (the summary not repeated), then yesterday's.
    const order = [SUMMARY, 'Newer entry today', 'Older entry today', 'Yesterday entry'].map(text =>
      handoff.indexOf(text),
    );
    expect(order.every(index => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(handoff.split(SUMMARY)).toHaveLength(2);
    expect(texts(prompt.slice(2, 4))).toEqual(['first', 'Hello']);
    expect(promptText(prompt[4])).toMatch(/^second <context>/);

    const [divider] = windowItems(h);
    expect(divider).toMatchObject({ kind: 'window', summary: SUMMARY });
    expect(h.sent).toContainEqual({ t: 'chat.item', item: divider });
    expect(cp.started).toEqual([stored(h).startSeq]);
    expect(h.store.pending()).toEqual([]);
  });

  it('keeps the system prompt frozen until it rotates', async () => {
    let core = 'prompt v1';
    const { run, runs } = fakeRun(() => ({ tokens: 10 }));
    const h = harness([], {
      run,
      instructions: () => core,
      window: conversationWindow({ contextWindow: 100_000, checkpoints: checkpoints().value, journal: noJournal }),
    });
    await say(h, 'first');
    core = 'prompt v2';
    await say(h, 'second');
    expect(runs.map(turn => turn.instructions)).toEqual(['prompt v1', 'prompt v1']);
    expect(windowItems(h)).toEqual([]);
    expect(texts(runs[1]!.messages).map(text => text.split(' <context>')[0])).toEqual(['first', 'answer 1', 'second']);
  });

  it('never rotates for a message steered into the running turn', async () => {
    const release = deferred();
    const cp = checkpoints();
    const before: string[][] = [];
    const options: WindowOptions = { contextWindow: 100, checkpoints: cp.value, journal: noJournal };
    const spy = (host: WindowHost): TurnWindow => {
      const real = new ConversationWindow(host, options);
      return {
        instructions: () => real.instructions(),
        messages: () => real.messages(),
        beforeTurn: (now, ids = [], o) => {
          before.push([...ids]);
          return real.beforeTurn(now, ids, o);
        },
        stepUsage: (tokens, dropped) => real.stepUsage(tokens, dropped),
        usage: () => real.usage(),
        restoreUsage: usage => real.restoreUsage(usage),
        turnEnded: info => real.turnEnded(info),
        tick: now => real.tick(now),
        close: () => real.close(),
      };
    };
    const h = harness([{ tools: [{ name: 'slow', input: {} }] }, { text: 'Adjusted' }, { text: 'Next' }], {
      tools: [slowTool('slow', release.promise)],
      window: spy,
    });
    await h.conversation.send('first');
    await until(() => h.conversation.turn.phase === 'working');
    await h.conversation.send('also this');
    release.resolve();
    await h.conversation.idle();
    // The first step used 100 of 100 tokens (the fuse), yet the steered message stayed in the same window.
    expect(before).toHaveLength(1);
    expect(windowItems(h)).toEqual([]);
    const steered = h.scripted.calls[1]!.prompt;
    expect(texts(steered).some(text => text.includes(HANDOFF_INTRO))).toBe(false);
    expect(texts(steered).join('|')).toContain('also this');
    expect(stored(h).fuse).toBe(true);
    // The next turn rotates.
    await say(h, 'next');
    expect(before).toHaveLength(2);
    expect(windowItems(h)).toHaveLength(1);
    expect(promptText(h.scripted.calls[2]!.prompt[1])).toContain(HANDOFF_INTRO);
  });

  it('blows the fuse when fitToBudget drops messages, and rotates before the next turn', async () => {
    const logs: string[] = [];
    const h = harness([{ text: 'Hello' }, { text: 'Fine' }, { text: 'Third' }], {
      contextBudget: 340,
      window: conversationWindow({
        contextWindow: 1_000_000,
        checkpoints: checkpoints().value,
        journal: noJournal,
        log: line => logs.push(line),
      }),
    });
    await say(h, 'a'.repeat(1200));
    expect(stored(h).fuse).toBe(false);
    // Over the budget now: the first exchange is dropped from the call.
    await say(h, 'short');
    expect(stored(h).fuse).toBe(true);
    expect(windowItems(h)).toEqual([]);
    await say(h, 'third');
    expect(windowItems(h)).toHaveLength(1);
    expect(logs.some(line => line.includes('new window (fuse)'))).toBe(true);
    const window = h.store.messagesFrom(stored(h).startSeq);
    expect(promptText(window[0])).toContain(HANDOFF_INTRO);
  });

  it('keeps its start and frozen prompt across a restart', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'mose-window-')), 'transcript.db');
    let core = 'prompt v1';
    const options: WindowOptions = { contextWindow: 100, checkpoints: checkpoints().value, journal: noJournal };
    const first = fakeRun(turn => ({ tokens: turn === 1 ? 95 : 10 }));
    const h1 = harness([], { file, run: first.run, instructions: () => core, window: conversationWindow(options) });
    await say(h1, 'first');
    core = 'prompt v2';
    await say(h1, 'second');
    expect(windowItems(h1)).toHaveLength(1);
    expect(first.runs[1]!.instructions).toBe('prompt v2');
    const before = stored(h1);
    h1.db.close();

    core = 'prompt v3';
    const second = fakeRun(() => ({ tokens: 10 }));
    const h2 = harness([], { file, run: second.run, instructions: () => core, window: conversationWindow(options) });
    await say(h2, 'third');
    expect(windowItems(h2)).toHaveLength(1);
    expect(stored(h2).startSeq).toBe(before.startSeq);
    const turn = second.runs[0]!;
    expect(turn.instructions).toBe('prompt v2');
    expect(turn.messages.map(message => message.role)).toEqual([
      'user',
      'user',
      'assistant',
      'user',
      'assistant',
      'user',
    ]);
    const sent = texts(turn.messages).map(text => text.split(' <context>')[0]);
    expect(sent[0]!.startsWith(HANDOFF_INTRO)).toBe(true);
    expect(sent.slice(1)).toEqual(['first', 'answer 1', 'second', 'answer 2', 'third']);
    h2.db.close();
  });

  it('keeps the whole history for pages and cuts the divider summary to MAX_WINDOW_SUMMARY', async () => {
    const long = 'Kyoto plans and the hotel. '.repeat(100).trim();
    const { run, runs } = fakeRun(turn => ({ tokens: turn === 1 ? 95 : 10 }));
    const h = harness([], {
      run,
      window: conversationWindow({
        contextWindow: 100,
        checkpoints: checkpoints(async () => ({ summary: long })).value,
        journal: noJournal,
      }),
    });
    await say(h, 'first');
    await say(h, 'second');
    const [divider] = windowItems(h);
    expect(long.length).toBeGreaterThan(MAX_WINDOW_SUMMARY);
    expect(divider!.summary!.length).toBeLessThanOrEqual(MAX_WINDOW_SUMMARY);
    expect(divider!.summary!.endsWith('…')).toBe(true);
    // The model gets the whole summary in the handoff.
    expect(promptText(runs[1]!.messages[0])).toContain(long);
    // Pages still reach the oldest items, past the divider.
    const all = h.store.page(undefined, 1000).items;
    expect(all[0]).toMatchObject({ kind: 'user', text: 'first' });
    expect(all.findIndex(item => item.kind === 'window')).toBeGreaterThan(1);
    const newest = h.store.page(undefined, 2);
    expect(h.conversation.older(newest.items[0]!.id).items[0]).toMatchObject({ kind: 'user', text: 'first' });
  });

  it.each([
    ['has nothing to say', async (): Promise<Answer> => undefined],
    [
      'throws',
      async (): Promise<Answer> => {
        throw new Error('model down');
      },
    ],
    ['never answers', () => new Promise<Answer>(() => {})],
  ])('still rotates when the summary %s, with the fallback summary and the journal', async (_name, answer) => {
    const today = localDate();
    const { run, runs } = fakeRun(turn => ({ tokens: turn === 1 ? 95 : 10 }));
    const h = harness([], {
      run,
      window: conversationWindow({
        contextWindow: 100,
        checkpoints: checkpoints(answer).value,
        journal: { read: date => (date === today ? '## 08:00–08:30 · Main chat\n\nBreakfast plans' : '') },
        flushTimeoutMs: 30,
        log: () => {},
      }),
    });
    await say(h, 'first');
    await say(h, 'second');
    expect(windowItems(h)).toMatchObject([{ kind: 'window', summary: FALLBACK_SUMMARY }]);
    const sent = texts(runs[1]!.messages);
    expect(sent[0]).toContain('Breakfast plans');
    expect(sent[0]).not.toContain('Summary of the earlier conversation');
    expect(sent.slice(1).map(text => text.split(' <context>')[0])).toEqual(['first', 'answer 1', 'second']);
  });
});

describe('a window between turns', () => {
  function idleWindow() {
    const store = new TranscriptStore(':memory:').forConversation(MAIN);
    const cp = checkpoints();
    const emitted: unknown[] = [];
    const window = new ConversationWindow(
      { store, emit: message => emitted.push(message), busy: () => false, instructions: () => 'prompt' },
      { contextWindow: 128_000, checkpoints: cp.value, journal: noJournal },
    );
    const ended = Date.parse('2026-12-07T10:00:00Z');
    store.beginTurn('t1', new Date(ended - 1000));
    store.appendMessages('t1', [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' },
    ]);
    store.endTurn('t1', 'completed', undefined, new Date(ended));
    return { store, cp, window, ended, emitted, minutes: (n: number) => ended + n * 60_000 };
  }

  it('under 30k tokens never prepares or rotates for idleness', () => {
    const { cp, window, minutes } = idleWindow();
    window.stepUsage(29_999, 0);
    window.turnEnded({ turnId: 't1', failed: false, now: minutes(0) });
    window.tick(minutes(40));
    expect(cp.flushes).toEqual([]);
    expect(window.beforeTurn(minutes(40))).toEqual({});
    expect(window.state.startSeq).toBe(0);
  });

  it('prepares at 20 idle minutes and rotates at 30 without making the turn wait', async () => {
    const { cp, window, minutes, emitted } = idleWindow();
    window.stepUsage(30_000, 0);
    window.turnEnded({ turnId: 't1', failed: false, now: minutes(0) });
    window.tick(minutes(19));
    expect(cp.flushes).toEqual([]);
    window.tick(minutes(20));
    expect(cp.flushes).toEqual([MAIN]);
    await until(() => window.state.summaries !== undefined);
    window.tick(minutes(25));
    expect(cp.flushes).toHaveLength(1);
    expect(window.beforeTurn(minutes(29))).toEqual({});
    expect(window.state.startSeq).toBe(0);
    expect(window.beforeTurn(minutes(30))).toEqual({});
    expect(window.state.startSeq).toBeGreaterThan(0);
    expect(emitted).toMatchObject([{ t: 'chat.item', item: { kind: 'window', summary: SUMMARY } }]);
    expect(window.state.summaries).toBeUndefined();
  });

  it('before a host turn rotates only for the hard threshold or the fuse, never for idleness or at 50%', () => {
    const idle = idleWindow();
    idle.window.stepUsage(30_000, 0);
    idle.window.turnEnded({ turnId: 't1', failed: false, now: idle.minutes(0) });
    expect(idle.window.beforeTurn(idle.minutes(40), [], { host: true })).toEqual({});
    expect(idle.window.state.startSeq).toBe(0);
    const soft = idleWindow();
    soft.window.stepUsage(70_000, 0);
    soft.window.turnEnded({ turnId: 't1', failed: false, now: soft.minutes(0) });
    expect(soft.window.beforeTurn(soft.minutes(1), [], { host: true })).toEqual({});
    expect(soft.window.state.startSeq).toBe(0);
    // A user turn would rotate at 50% (it waits for the summary).
    expect(soft.window.beforeTurn(soft.minutes(1))).toMatchObject({ notice: TIDYING });
    const hard = idleWindow();
    hard.window.stepUsage(90_000, 0);
    hard.window.turnEnded({ turnId: 't1', failed: false, now: hard.minutes(0) });
    expect(hard.window.beforeTurn(hard.minutes(1), [], { host: true })).toMatchObject({ notice: TIDYING });
    const fuse = idleWindow();
    fuse.window.stepUsage(10_000, 3);
    fuse.window.turnEnded({ turnId: 't1', failed: false, now: fuse.minutes(0) });
    expect(fuse.window.beforeTurn(fuse.minutes(1), [], { host: true })).toMatchObject({ notice: TIDYING });
  });

  it('puts its usage back as it was', () => {
    const { window, minutes } = idleWindow();
    window.stepUsage(1000, 0);
    window.turnEnded({ turnId: 't1', failed: false, now: minutes(0) });
    const before = window.usage();
    expect(before).toEqual({ used: 1000, lastTurnUsage: 1000, fuse: false });
    window.stepUsage(127_000, 2);
    window.turnEnded({ turnId: 't2', failed: false, now: minutes(1) });
    window.restoreUsage(before);
    expect(window.state).toMatchObject(before);
    expect(window.usage()).toEqual(before);
  });
});

/** A window over a stored turn (two messages), outside any Conversation. */
function between(cp = checkpoints(), options: Partial<WindowOptions> = {}) {
  const store = new TranscriptStore(':memory:').forConversation(MAIN);
  const emitted: unknown[] = [];
  const window = new ConversationWindow(
    { store, emit: message => emitted.push(message), busy: () => false, instructions: () => 'prompt' },
    { contextWindow: 100, checkpoints: cp.value, journal: noJournal, log: () => {}, ...options },
  );
  const ended = Date.parse('2026-12-07T10:00:00Z');
  store.beginTurn('t1', new Date(ended - 1000));
  store.appendMessages('t1', [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'hello' },
  ]);
  store.endTurn('t1', 'completed', undefined, new Date(ended));
  return { store, cp, window, ended, emitted };
}

const dividers = (emitted: readonly unknown[]) =>
  emitted.flatMap(message => {
    const item = (message as { t: string; item?: ChatItem }).item;
    return item?.kind === 'window' ? [item] : [];
  });

/** A tool that records what its turn's scope says. */
function probeTool(seen: { scope?: TurnScope; texts?: readonly string[] }): HostTool {
  return {
    name: 'probe',
    description: 'Records the turn scope',
    inputSchema: z.object({}).passthrough(),
    execute: async (_input, { scope }) => {
      seen.scope = scope;
      seen.texts = scope.userTexts();
      return { success: true, content: [{ type: 'text', text: 'probed' }] };
    },
  };
}

describe('the summaries a window keeps', () => {
  it('uses the part a joined flush covered, and summarises the rest before rotating', async () => {
    let n = 0;
    const cp = checkpoints(async () => (++n === 1 ? { summary: 'First part.', throughSeq: 1 } : { summary: 'Rest.' }));
    const { window, store, emitted } = between(cp);
    cp.fake.through = () => store.lastMessageSeq();
    window.stepUsage(60, 0);
    window.turnEnded({ turnId: 't1', failed: false, now: Date.now() });
    await until(() => window.state.summaries?.length === 1);
    // The flush covered message 1 of 2: not ready, so the turn waits for one more.
    expect(window.state.summaries).toMatchObject([{ summary: 'First part.', throughSeq: 1 }]);
    const { wait } = window.beforeTurn(Date.now());
    expect(wait).toBeDefined();
    await wait;
    expect(cp.flushes).toHaveLength(2);
    expect(dividers(emitted)).toMatchObject([{ summary: 'First part.\n\nRest.' }]);
  });

  it('keeps summaries of flushes it did not start, so an idle rotation needs no wait', () => {
    const cp = checkpoints();
    const { window, store, ended, emitted } = between(cp, { contextWindow: 128_000 });
    window.stepUsage(30_000, 0);
    window.turnEnded({ turnId: 't1', failed: false, now: ended });
    const at = new Date(ended).toISOString();
    // Another conversation's checkpoint is not this window's.
    cp.emit('another-topic', { summary: 'Elsewhere.', at, throughSeq: 99 });
    cp.emit(MAIN, { summary: 'From the clock.', at, throughSeq: store.lastMessageSeq() });
    expect(window.state.summaries).toMatchObject([{ summary: 'From the clock.' }]);
    expect(window.beforeTurn(ended + 30 * 60_000)).toEqual({});
    expect(cp.flushes).toEqual([]);
    expect(dividers(emitted)).toMatchObject([{ summary: 'From the clock.' }]);
    // A flush of the old window that ends after the rotation stays out of the new one.
    const startSeq = window.state.startSeq;
    cp.emit(MAIN, { summary: 'Too late.', at, throughSeq: startSeq - 1 });
    expect(window.state.summaries).toBeUndefined();
    cp.emit(MAIN, { summary: 'New window.', at, throughSeq: startSeq + 1 });
    expect(window.state.summaries).toMatchObject([{ summary: 'New window.' }]);
  });

  it('keeps the newest summaries within SUMMARY_CHARS', () => {
    const cp = checkpoints();
    const { window } = between(cp);
    const at = new Date().toISOString();
    for (let n = 1; n <= 6; n++) cp.emit(MAIN, { summary: `${n}`.repeat(2000), at: `${at}#${n}`, throughSeq: n });
    const kept = window.state.summaries!;
    expect(kept.reduce((total, each) => total + each.summary.length, 0)).toBeLessThanOrEqual(SUMMARY_CHARS);
    expect(kept.map(each => each.summary[0])).toEqual(['4', '5', '6']);
  });
});

describe('a window and its conversation', () => {
  it('has the checkpoints count the turn before the window may start a summary', async () => {
    const order: string[] = [];
    const real = conversationWindow({ contextWindow: 100_000, checkpoints: checkpoints().value, journal: noJournal });
    const h = harness([{ text: 'Hi' }], {
      window: host => {
        const window = real(host);
        return {
          ...window,
          instructions: () => window.instructions(),
          messages: () => window.messages(),
          beforeTurn: (now, ids, o) => window.beforeTurn(now, ids, o),
          stepUsage: (tokens, dropped) => window.stepUsage(tokens, dropped),
          turnEnded: info => {
            order.push('window');
            window.turnEnded(info);
          },
          tick: now => window.tick(now),
          close: () => window.close(),
        };
      },
      turnEnding: () => order.push('count'),
      turnEnded: () => order.push('ended'),
    });
    await say(h, 'hello');
    expect(order).toEqual(['count', 'window', 'ended']);
  });

  it('stops when the host closes: the summary call is aborted and nothing more is written', async () => {
    const closing = new AbortController();
    const cp = checkpoints(() => new Promise<Answer>(() => {}));
    const { window, store } = between(cp, { signal: closing.signal });
    window.stepUsage(60, 0);
    window.turnEnded({ turnId: 't1', failed: false, now: Date.now() });
    await until(() => cp.flushes.length === 1);
    const before = store.getMeta(WINDOW_KEY);
    closing.abort();
    expect(cp.signals[0]!.aborted).toBe(true);
    await window.settled();
    expect(window.beforeTurn(Date.now())).toEqual({});
    window.stepUsage(99, 1);
    expect(store.getMeta(WINDOW_KEY)).toBe(before);
  });

  it('the factory settles once every window has stopped', async () => {
    const closing = new AbortController();
    const cp = checkpoints(() => new Promise<Answer>(() => {}));
    const windows = conversationWindow({
      contextWindow: 100,
      checkpoints: cp.value,
      journal: noJournal,
      signal: closing.signal,
    });
    const h = harness([], { run: fakeRun(() => ({ tokens: 60 })).run, window: windows });
    await say(h, 'first');
    await until(() => cp.flushes.length === 1);
    let settled = false;
    void windows.settled().then(() => {
      settled = true;
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    closing.abort();
    await until(() => settled);
  });

  it('of a deleted topic writes nothing when its summary comes back, and the turn is not counted', async () => {
    const gate = deferred<Answer>();
    const cp = checkpoints(() => gate.promise);
    const turnEnding = vi.fn();
    const { conversations, store } = conversationsHarness([], {
      wiring: () => ({
        run: fakeRun(() => ({ tokens: 60 })).run,
        window: conversationWindow({ contextWindow: 100, checkpoints: cp.value, journal: noJournal }),
        turnEnding,
      }),
    });
    const topic = conversations.createTopic('plan the trip');
    await topic.send('plan the trip');
    await topic.idle();
    await until(() => cp.flushes.length === 1);
    expect(turnEnding).toHaveBeenCalledTimes(1);
    const listeners = cp.listeners.size;
    await conversations.deleteTopic(topic.id);
    expect(cp.listeners.size).toBe(listeners - 1);
    gate.resolve({});
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(store.forConversation(topic.id).getMeta(WINDOW_KEY)).toBeUndefined();
  });

  it('does not count a turn that ends because its topic is deleted', async () => {
    const release = deferred();
    const turnEnding = vi.fn();
    const { conversations, scripted } = conversationsHarness([{ tools: [{ name: 'slow', input: {} }] }], {
      tools: [slowTool('slow', release.promise)],
      wiring: () => ({ turnEnding }),
    });
    const topic = conversations.createTopic('look this up');
    await topic.send('look this up');
    await until(() => scripted.calls.length === 1);
    await conversations.deleteTopic(topic.id);
    expect(turnEnding).not.toHaveBeenCalled();
  });

  it('keeps a browser task in its window (a hand-back, a reply while it waits) unless the fuse blew', async () => {
    let waiting = false;
    let hold = false;
    const gate = deferred<Answer>();
    const cp = checkpoints(() => (hold ? gate.promise : Promise.resolve({})));
    const queued = vi.fn();
    const userReply = vi.fn(async () => {
      waiting = false;
    });
    const tokens = [60, 60, 95, 10];
    const h = harness([], {
      run: fakeRun(turn => ({ tokens: tokens[turn - 1] ?? 10 })).run,
      window: conversationWindow({ contextWindow: 100, checkpoints: cp.value, journal: noJournal }),
      browserWaiting: () => waiting,
      userReply,
      queued,
    });
    cp.fake.through = () => h.store.lastMessageSeq();
    await say(h, 'first');
    await until(() => stored(h).summaries?.length === 1);
    // The window's own flush is done with too (not only its listener).
    await new Promise(resolve => setTimeout(resolve, 5));
    // At 50%: a user turn would rotate now; the task's hand-back does not.
    h.conversation.resumeAfterHandback('The user handed the browser back.');
    await h.conversation.idle();
    await until(() => stored(h).summaries?.length === 2);
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(windowItems(h)).toEqual([]);
    waiting = true;
    hold = true;
    await say(h, 'my reply');
    expect(userReply).toHaveBeenCalledTimes(1);
    expect(windowItems(h)).toEqual([]);
    // That turn blew the fuse, and its summary is still being written: the hand-back waits for it, holding on.
    await until(() => cp.flushes.length === 3);
    h.conversation.resumeAfterHandback('The user handed the browser back.');
    expect(h.conversation.turn).toMatchObject({ phase: 'preparing', activity: { text: TIDYING } });
    expect(h.conversation.busy).toBe(true);
    expect(queued).not.toHaveBeenCalled();
    gate.resolve({});
    await until(() => windowItems(h).length === 1);
    await h.conversation.idle();
  });

  it('puts the divider above the messages that start the new window, and resets the context meter', async () => {
    const gate = deferred<Answer>();
    const cp = checkpoints(() => gate.promise);
    const { run } = fakeRun(() => ({ tokens: 600 }));
    const h = harness([], {
      run,
      contextWindow: 1000,
      window: conversationWindow({ contextWindow: 1000, checkpoints: cp.value, journal: noJournal }),
    });
    await say(h, 'first');
    expect(storedContextUse(h.store)?.used).toBe(600);
    await h.conversation.send('second');
    await h.conversation.send('and this');
    h.conversation.notice('The browser restarted.');
    gate.resolve({});
    await until(() => windowItems(h).length === 1);
    await h.conversation.idle();
    const all = h.store.page(undefined, 1000).items;
    expect(all.map(item => (item.kind === 'window' ? 'divider' : 'text' in item ? item.text : item.kind))).toEqual([
      'first',
      'answer 1',
      'The browser restarted.',
      'divider',
      'second',
      'and this',
      'answer 2',
    ]);
    const [divider] = windowItems(h);
    // The new window's items start at the divider: the next handoff's tail has the messages below it.
    expect(stored(h).itemSeq).toBe(h.store.itemSeq(divider!.id));
    // Pages get the conversation again, in that order; the meter starts from what the new window holds.
    const at = h.sent.findIndex(message => message.t === 'chat.item' && message.item.id === divider!.id);
    const after = h.sent.slice(at);
    const reset = after.find(message => message.t === 'chat.reset');
    expect(reset && 'items' in reset && reset.items.map(item => item.kind)).toEqual([
      'user',
      'agent',
      'notice',
      'window',
      'user',
      'user',
    ]);
    const context = after.find(message => message.t === 'chat.context');
    expect(context && 'context' in context && context.context.used).toBeGreaterThan(0);
    expect(context && 'context' in context && context.context.used).toBeLessThan(600);
  });

  it('gives back a topic slot while it waits for the summary (Stop and send), and takes one after', async () => {
    const gate = deferred<Answer>();
    const cp = checkpoints(() => gate.promise);
    const runs: string[] = [];
    const run = async (turn: TurnRun): Promise<TurnResult> => {
      const first = runs.length === 0;
      runs.push(promptText(turn.messages.at(-1)).split(' <context>')[0]!);
      turn.events.stepStarted();
      turn.events.stepEnded({ toolCalls: false, inputTokens: first ? 95 : 10, droppedMessages: 0 });
      if (first)
        await new Promise<void>(resolve => {
          if (turn.signal.aborted) resolve();
          else turn.signal.addEventListener('abort', () => resolve(), { once: true });
        });
      return { outcome: first ? 'interrupted' : 'completed' };
    };
    const { conversations, store } = conversationsHarness([], {
      maxTopicTurns: 1,
      wiring: () => ({
        run,
        window: conversationWindow({ contextWindow: 100, checkpoints: cp.value, journal: noJournal, log: () => {} }),
      }),
    });
    const a = conversations.createTopic('first in a');
    await a.send('first in a');
    await until(() => runs.length === 1);
    // The step blew the fuse; Stop and send: the follow-up waits for the summary without the slot.
    await a.send('instead', { stop: true });
    await until(() => a.turn.activity?.text === TIDYING);
    const b = conversations.createTopic('in b');
    await b.send('in b');
    await b.idle();
    expect(runs).toEqual(['first in a', 'in b']);
    gate.resolve({});
    await a.idle();
    expect(runs).toEqual(['first in a', 'in b', 'instead']);
    const items = store.forConversation(a.id).page(undefined, 100).items;
    expect(items.map(item => item.kind)).toEqual(['user', 'window', 'user']);
  });

  it('leaves the window as it was when a host turn is dropped (its steps used no context)', async () => {
    const tokens = [30, 95, 40];
    const h = harness([], {
      run: fakeRun(turn => ({ tokens: tokens[turn - 1] ?? 10 })).run,
      contextWindow: 100,
      window: conversationWindow({ contextWindow: 100, checkpoints: checkpoints().value, journal: noJournal }),
    });
    await say(h, 'first');
    const before = { used: stored(h).used, lastTurnUsage: stored(h).lastTurnUsage, fuse: stored(h).fuse };
    expect(before).toEqual({ used: 30, lastTurnUsage: 30, fuse: false });
    const start = h.conversation.startHost({ text: 'Check.', origin: { kind: 'review' }, keep: () => false });
    if (!('done' in start)) throw new Error('refused');
    expect((await start.done).dropped).toBe(true);
    // Its 95% step blew the fuse while it ran; dropped, nothing of it counts.
    expect(stored(h)).toMatchObject(before);
    expect(storedContextUse(h.store)?.used).toBe(30);
    await say(h, 'second');
    expect(windowItems(h)).toEqual([]);
  });

  it('makes a waiting host turn the user turn once the user writes into it', async () => {
    const gate = deferred<Answer>();
    const cp = checkpoints(() => gate.promise);
    const seen: { scope?: TurnScope; texts?: readonly string[] } = {};
    const h = harness([{ text: 'Hello' }, { tools: [{ name: 'probe', input: {} }] }, { text: 'Done' }], {
      tools: [probeTool(seen)],
      // The first step used 100 tokens: past the hard threshold (a host turn does not rotate at 50%).
      window: conversationWindow({ contextWindow: 140, checkpoints: cp.value, journal: noJournal }),
    });
    await say(h, 'first');
    const start = h.conversation.startHost({ text: '', context: 'A scheduled check-in.', origin: { kind: 'review' } });
    const turnId = 'turnId' in start ? start.turnId : undefined;
    expect(turnId).toBeTruthy();
    expect(h.conversation.turn.activity?.text).toBe(TIDYING);
    await h.conversation.send('also me');
    gate.resolve({});
    await until(() => seen.scope !== undefined);
    await h.conversation.idle();
    expect(seen.scope).toMatchObject({ turnId, startedBy: 'user' });
    expect(seen.texts).toEqual(['also me']);
  });

  it('stores the frozen prompt under its own key, written only when a window starts', async () => {
    let core = 'prompt v1';
    const { run } = fakeRun(() => ({ tokens: 10 }));
    const h = harness([], {
      run,
      instructions: () => core,
      window: conversationWindow({ contextWindow: 100_000, checkpoints: checkpoints().value, journal: noJournal }),
    });
    await say(h, 'first');
    expect(h.store.getMeta(WINDOW_PROMPT_KEY)).toBe('prompt v1');
    expect(stored(h)).not.toHaveProperty('instructions');
    const keys: string[] = [];
    const setMeta = h.db.setMeta.bind(h.db);
    h.db.setMeta = (conversation, key, value) => {
      keys.push(key);
      setMeta(conversation, key, value);
    };
    core = 'prompt v2';
    await say(h, 'second');
    expect(keys).toContain(WINDOW_KEY);
    expect(keys).not.toContain(WINDOW_PROMPT_KEY);
    expect(h.store.getMeta(WINDOW_PROMPT_KEY)).toBe('prompt v1');
  });
});
