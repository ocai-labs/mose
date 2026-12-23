// The turn's rules, without a real model: state transitions, steering, stop, stop-and-send, abort of a running call,
// and a host restart mid-turn.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chatgptTools } from '@mose/chatgpt';
import type { ChatItem } from '@mose/protocol';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { TranscriptStore } from '../../src/chat/transcript.ts';
import { CUT_OFF_REPLY, CUT_OFF_SILENT, runTurn, type TurnEvents } from '../../src/chat/turn-runner.ts';
import type { HostTool, TurnScope } from '../../src/tools/host-tool.ts';
import { harness, quickTool, SECRET, slowTool } from './helpers/harness.ts';
import { deferred, promptText, until } from './helpers/scripted-model.ts';

const items = (h: ReturnType<typeof harness>) => h.store.page().items;
const userTexts = (prompt: any[]) => prompt.filter(m => m.role === 'user').map(promptText);

describe('a turn', () => {
  it('goes preparing → thinking → answering → idle and stores what the model said', async () => {
    const h = harness([{ text: 'Hello there' }]);
    await h.conversation.send('hi');
    await h.conversation.idle();
    expect(h.phases()).toEqual(['preparing', 'thinking', 'answering', 'thinking', 'idle']);
    const last = h.turns().at(-1)!;
    expect(last.last?.outcome).toBe('completed');
    expect(last.canInterrupt).toBe(false);
    const [user, agent] = items(h);
    expect(user).toMatchObject({ kind: 'user', text: 'hi' });
    expect(agent).toMatchObject({ kind: 'agent', text: 'Hello there', done: true, phase: 'final_answer' });
    const messages = h.store.messages();
    expect(messages.map(m => m.role)).toEqual(['user', 'assistant']);
    // The local time rides on the user turn, not the system prompt.
    expect(promptText(messages[0])).toMatch(/^hi <context>User local time: \d{4}-\d{2}-\d{2}/);
    expect(h.scripted.calls[0]!.prompt[0]).toMatchObject({ role: 'system', content: 'You are a test assistant.' });
  });

  it('shows tool steps as cards with an allowlisted presentation', async () => {
    const release = deferred();
    release.resolve();
    const h = harness(
      [
        {
          text: 'Looking.',
          tools: [{ name: 'browser_navigate', input: { url: 'https://user:pw@example.com/x?code=1' } }],
        },
        { text: 'Found it' },
      ],
      {
        tools: [slowTool('browser_navigate', release.promise)],
      },
    );
    await h.conversation.send('find it');
    await h.conversation.idle();
    const card = items(h).find(item => item.kind === 'tool') as Extract<ChatItem, { kind: 'tool' }>;
    // No credentials, query or raw arguments: the card's URL comes from the result, without its query.
    expect(card.presentation).toEqual({
      title: 'Open page',
      detail: 'Done page',
      url: 'https://example.com/a',
      status: 'done',
    });
    const agents = items(h).filter(item => item.kind === 'agent');
    expect(agents.map(a => (a as any).phase)).toEqual(['commentary', 'final_answer']);
    expect(h.store.messages().map(m => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
  });

  it('refuses to send without a model', async () => {
    const h = harness([], { model: () => undefined });
    expect(h.conversation.turn.input).toBe('none');
    expect(h.conversation.turn.blocked).toBe('noModel');
    await expect(h.conversation.send('hi')).rejects.toThrow(/No model/);
  });

  it('ends as failed with a host notice when the model call fails', async () => {
    const h = harness([{ error: Object.assign(new Error('Unauthorized'), { statusCode: 401 }) }]);
    await h.conversation.send('hi');
    await h.conversation.idle();
    expect(h.conversation.turn.last).toMatchObject({ outcome: 'failed' });
    const notice = items(h).find(item => item.kind === 'notice');
    expect(notice).toMatchObject({ text: expect.stringContaining('HTTP 401') });
  });

  it('makes the last step a reply: no tool calls, and a note asking for what it found', async () => {
    // A model that obeys the tool choice: it keeps calling tools until it may not.
    const h = harness(
      Array.from(
        { length: 10 },
        () => (call: { toolChoice?: unknown }) =>
          (call.toolChoice as { type?: string } | undefined)?.type === 'none'
            ? { text: 'Here is what I found so far.' }
            : { tools: [{ name: 'again', input: {} }] },
      ),
      { tools: [quickTool('again')], maxSteps: 3 },
    );
    await h.conversation.send('loop');
    await h.conversation.idle();
    expect(h.scripted.calls).toHaveLength(3);
    expect(h.scripted.calls.map(call => call.toolChoice?.type)).toEqual(['auto', 'auto', 'none']);
    // The tools stay offered on the last step, so the cached prefix does not change.
    expect(h.scripted.calls[2]!.tools).toEqual(h.scripted.calls[1]!.tools);
    expect(userTexts(h.scripted.calls[2]!.prompt).at(-1)).toMatch(/last step of this turn/);
    expect(h.conversation.turn.last).toMatchObject({
      outcome: 'completed',
      detail: 'Reached the step limit and replied with what it had',
    });
    expect(
      items(h)
        .filter(item => item.kind === 'agent')
        .at(-1),
    ).toMatchObject({
      text: 'Here is what I found so far.',
      phase: 'final_answer',
    });
    // The note was for that call only: the stored history has no trace of it.
    expect(JSON.stringify(h.store.messages())).not.toMatch(/last step of this turn/);
  });

  it('still says it stopped when a model calls tools on the last step anyway', async () => {
    const h = harness(
      Array.from({ length: 10 }, () => ({ tools: [{ name: 'again', input: {} }] })),
      { tools: [quickTool('again')], maxSteps: 3 },
    );
    await h.conversation.send('loop');
    await h.conversation.idle();
    expect(h.scripted.calls).toHaveLength(3);
    expect(h.conversation.turn.last).toMatchObject({ outcome: 'completed', detail: 'Stopped after the step limit' });
  });

  it('fails with a notice when the output limit cuts the reply off before it says anything', async () => {
    const h = harness([{ cutOff: true }]);
    await h.conversation.send('hi');
    await h.conversation.idle();
    expect(h.conversation.turn.last).toMatchObject({ outcome: 'failed', detail: CUT_OFF_SILENT });
    expect(items(h).find(item => item.kind === 'notice')).toMatchObject({ text: CUT_OFF_SILENT });
  });

  it('keeps a reply the output limit cut short, and says it was cut', async () => {
    const h = harness([{ text: 'Half of the answer', cutOff: true }]);
    await h.conversation.send('hi');
    await h.conversation.idle();
    expect(h.conversation.turn.last).toMatchObject({ outcome: 'completed', detail: CUT_OFF_REPLY });
    expect(items(h).find(item => item.kind === 'agent')).toMatchObject({ text: 'Half of the answer' });
  });

  it('redacts secrets from tool output before the model sees it', async () => {
    const h = harness([{ tools: [{ name: 'leaky', input: {} }] }, { text: 'done' }], {
      tools: [quickTool('leaky', `key=${SECRET} and Bearer abc.def`)],
    });
    await h.conversation.send('go');
    await h.conversation.idle();
    const tool = JSON.stringify(h.store.messages().find(m => m.role === 'tool'));
    expect(tool).not.toContain(SECRET);
    expect(tool).not.toContain('abc.def');
    expect(JSON.stringify(h.scripted.calls[1]!.prompt)).not.toContain(SECRET);
  });
});

describe("a search the model's service runs itself", () => {
  const searchStep = {
    parts: [
      { type: 'text-start', id: 'a' },
      { type: 'text-delta', id: 'a', delta: 'Let me check.' },
      { type: 'text-end', id: 'a' },
      { type: 'tool-call', toolCallId: 'ws_1', toolName: 'web_search', input: '{}', providerExecuted: true },
      {
        type: 'tool-result',
        toolCallId: 'ws_1',
        toolName: 'web_search',
        result: { action: { type: 'search', query: 'node latest lts' } },
      },
      { type: 'text-start', id: 'b' },
      { type: 'text-delta', id: 'b', delta: 'Node 26 is the latest LTS \uE200cite\uE202turn0search0\uE201.' },
      { type: 'text-end', id: 'b' },
      { type: 'source', sourceType: 'url', id: 's1', url: 'https://nodejs.org/en?utm_source=openai', title: 'Node.js' },
      { type: 'source', sourceType: 'url', id: 's2', url: 'https://nodejs.org/en', title: 'Node.js again' },
      { type: 'source', sourceType: 'url', id: 's3', url: 'javascript:alert(1)', title: 'bad' },
      { type: 'source', sourceType: 'url', id: 's4', url: 'https://endoflife.date/nodejs' },
    ],
  };

  it('shows no card for the search: the narration is commentary and the answer carries the cited pages', async () => {
    const h = harness([searchStep], { serviceTools: chatgptTools() });
    await h.conversation.send('latest node?');
    await h.conversation.idle();
    expect(h.scripted.calls).toHaveLength(1);
    expect(h.scripted.calls[0]!.tools).toContain('web_search');
    const shown = items(h).filter(item => item.kind !== 'user');
    expect(shown.map(item => item.kind)).toEqual(['agent', 'agent']);
    expect(shown[0]).toMatchObject({ text: 'Let me check.', phase: 'commentary' });
    expect(shown[1]).toMatchObject({ phase: 'final_answer' });
    expect((shown[1] as Extract<ChatItem, { kind: 'agent' }>).sources).toEqual([
      { url: 'https://nodejs.org/en', title: 'Node.js' },
      { url: 'https://endoflife.date/nodejs' },
    ]);
    expect(h.turns().at(-1)!.last?.outcome).toBe('completed');
  });

  it('keeps where the answer cites each page, as offsets into its text', async () => {
    // 'é' and the emoji count as one code point each, as the service counts; the emoji is two UTF-16 units.
    const text = 'Node 26 \uE200cite\uE202turn0search0\uE201 is LTS 😀 \uE200cite\uE202turn0search1\uE201.';
    const mark = (n: number) => [...text].indexOf('\uE201', n === 0 ? 0 : [...text].indexOf('\uE201') + 1) + 1;
    const cite = (url: string, end: number) => ({
      source: { type: 'source', sourceType: 'url', id: url, url, title: 'Page' },
      startIndex: 0,
      endIndex: end,
    });
    const step = {
      parts: [
        { type: 'text-start', id: 'b' },
        { type: 'text-delta', id: 'b', delta: text },
        {
          type: 'text-end',
          id: 'b',
          citations: [
            cite('https://endoflife.date/nodejs?utm_source=openai', mark(0)),
            cite('https://nodejs.org/en', mark(1)),
            cite('https://endoflife.date/nodejs', 999),
          ],
        },
        { type: 'source', sourceType: 'url', id: 's1', url: 'https://nodejs.org/en', title: 'Node.js' },
      ],
    };
    const h = harness([step], { serviceTools: chatgptTools() });
    await h.conversation.send('latest node?');
    await h.conversation.idle();
    const answer = items(h).find(item => item.kind === 'agent') as Extract<ChatItem, { kind: 'agent' }>;
    expect(answer.sources).toEqual([
      { url: 'https://endoflife.date/nodejs', title: 'Page' },
      { url: 'https://nodejs.org/en', title: 'Page' },
    ]);
    const first = text.indexOf('\uE201') + 1;
    const second = text.lastIndexOf('\uE201') + 1;
    expect(answer.cites).toEqual([
      { at: first, source: 0 },
      { at: second, source: 1 },
      { at: text.length, source: 0 },
    ]);
  });

  it('keeps the search in the history the next turn sends', async () => {
    const h = harness([searchStep, { text: 'Yes.' }], { serviceTools: chatgptTools() });
    await h.conversation.send('latest node?');
    await h.conversation.idle();
    await h.conversation.send('sure?');
    await h.conversation.idle();
    const replayed = JSON.stringify(h.scripted.calls[1]!.prompt);
    expect(replayed).toContain('ws_1');
    expect(replayed).toContain('node latest lts');
    expect(h.turns().at(-1)!.last?.outcome).toBe('completed');
  });
});

describe('a message sent mid-turn', () => {
  it('shows at once in the running turn and reaches the model at the next step', async () => {
    const release = deferred();
    const h = harness([{ tools: [{ name: 'slow', input: {} }] }, { text: 'Adjusted' }], {
      tools: [slowTool('slow', release.promise)],
    });
    await h.conversation.send('first');
    await until(() => h.conversation.turn.phase === 'working');
    const turnId = h.conversation.turn.turnId;
    await h.conversation.send('also this');
    const steered = items(h).find(item => item.kind === 'user' && item.text === 'also this');
    expect(steered).toMatchObject({ turnId });
    await h.conversation.idle();
    expect(userTexts(h.scripted.calls[1]!.prompt).join('|')).toContain('also this');
    // Stored in the order the model saw it: the step, then the steered message, then the answer.
    expect(h.store.messages().map(m => m.role)).toEqual(['user', 'assistant', 'tool', 'user', 'assistant']);
    expect(h.store.pending()).toEqual([]);
    expect(h.scripted.calls).toHaveLength(2);
  });

  it('ends a running browser call early, and the call says so', async () => {
    const seen: { aborted?: string } = {};
    const h = harness(
      [{ tools: [{ name: 'browser_navigate', input: { url: 'https://a.example' } }] }, { text: 'ok' }],
      {
        tools: [slowTool('browser_navigate', new Promise(() => {}), seen)],
      },
    );
    await h.conversation.send('open it');
    await until(() => h.conversation.turn.phase === 'working');
    await h.conversation.send('no, the other one');
    await h.conversation.idle();
    expect(seen.aborted).toBe('user');
    const card = items(h).find(item => item.kind === 'tool');
    expect(card).toMatchObject({ done: true, presentation: { status: 'cancelled' } });
  });

  it('holds tool calls of the same step that had not started', async () => {
    const release = deferred();
    let ran = 0;
    const second = {
      ...quickTool('browser_snapshot'),
      execute: async (_: unknown, { scope }: any) => {
        if (scope.heldByUserMessage())
          return { success: false, content: [{ type: 'text', text: 'held' }], status: 'cancelled' };
        ran++;
        return { success: true, content: [{ type: 'text', text: 'snap' }] };
      },
    } as any;
    const h = harness(
      [
        {
          tools: [
            { name: 'slow', input: {} },
            { name: 'browser_snapshot', input: {} },
          ],
        },
        { text: 'ok' },
      ],
      { tools: [slowTool('slow', release.promise), second] },
    );
    await h.conversation.send('go');
    await until(() => h.conversation.turn.phase === 'working');
    await h.conversation.send('wait');
    release.resolve();
    await h.conversation.idle();
    expect(ran).toBe(0);
  });

  // The SDK reports a steered message delivered when the step starts; it is stored only when the step ends.
  for (const [how, next] of [
    ['stopped', { text: 'never', gate: new Promise(() => {}) }],
    ['fails', { error: new Error('boom') }],
  ] as const)
    it(`is kept when the step that received it ${how}`, async () => {
      const h = harness([{ tools: [{ name: 'slow', input: {} }] }, next], {
        tools: [slowTool('slow', new Promise(() => {}))],
      });
      await h.conversation.send('first');
      await until(() => h.conversation.turn.phase === 'working');
      await h.conversation.send('also this');
      await until(() => h.scripted.calls.length === 2);
      if (how === 'stopped') await h.conversation.interrupt();
      await h.conversation.idle();
      expect(userTexts(h.store.messages()).join('|')).toContain('also this');
      expect(h.store.pending()).toEqual([]);
    });

  it('is stored before the text of the stopped step that received it', async () => {
    const h = harness(
      [
        { tools: [{ name: 'slow', input: {} }] },
        { text: 'Sure, doing the other thing', textFirst: true, gate: new Promise(() => {}) },
      ],
      { tools: [slowTool('slow', new Promise(() => {}))] },
    );
    await h.conversation.send('first');
    await until(() => h.conversation.turn.phase === 'working');
    await h.conversation.send('also this');
    await until(() => items(h).some(item => item.kind === 'agent' && item.text.startsWith('Sure')));
    await h.conversation.interrupt();
    const messages = h.store.messages();
    expect(messages.map(m => m.role)).toEqual(['user', 'assistant', 'tool', 'user', 'assistant']);
    expect(promptText(messages[3])).toContain('also this');
    expect(promptText(messages[4])).toBe('Sure, doing the other thing');
    expect(h.store.pending()).toEqual([]);
  });

  it('is stored once when its step finished and a later step is stopped', async () => {
    const h = harness(
      [
        { tools: [{ name: 'slow', input: {} }] },
        { tools: [{ name: 'quick', input: {} }] },
        { text: 'Sure, doing the other thing', textFirst: true, gate: new Promise(() => {}) },
      ],
      { tools: [slowTool('slow', new Promise(() => {})), quickTool('quick')] },
    );
    await h.conversation.send('first');
    await until(() => h.conversation.turn.phase === 'working');
    await h.conversation.send('also this');
    await until(() => items(h).some(item => item.kind === 'agent' && item.text.startsWith('Sure')));
    await h.conversation.interrupt();
    const messages = h.store.messages();
    expect(messages.map(m => m.role)).toEqual(['user', 'assistant', 'tool', 'user', 'assistant', 'tool', 'assistant']);
    expect(promptText(messages[3])).toContain('also this');
    expect(userTexts(messages).filter(text => text.includes('also this'))).toHaveLength(1);
    expect(promptText(messages[6])).toBe('Sure, doing the other thing');
    expect(h.store.pending()).toEqual([]);
  });
});

describe('stop', () => {
  it('ends the turn as interrupted, closes running steps, and tells the next turn', async () => {
    const h = harness([{ text: 'Working on it', tools: [{ name: 'slow', input: {} }] }, { text: 'Next answer' }], {
      tools: [slowTool('slow', new Promise(() => {}))],
    });
    await h.conversation.send('long task');
    await until(() => h.conversation.turn.phase === 'working');
    const stopping = h.conversation.interrupt();
    expect(h.conversation.turn.phase).toBe('stopping');
    expect(h.conversation.turn.canInterrupt).toBe(false);
    await stopping;
    expect(h.conversation.turn).toMatchObject({ phase: 'idle', last: { outcome: 'interrupted' } });
    expect(items(h).find(item => item.kind === 'tool')).toMatchObject({
      done: true,
      presentation: { status: 'cancelled' },
    });
    // The text before the stopped step's tool call was narration, not the answer: the page keeps it in the task card.
    expect(items(h).find(item => item.kind === 'agent')).toMatchObject({ text: 'Working on it', phase: 'commentary' });
    await h.conversation.send('next');
    await h.conversation.idle();
    expect(promptText(h.scripted.calls[1]!.prompt.at(-1))).toContain('stopped your previous turn');
  });

  it('with a message (Stop and send) ends the turn, then runs the message in a new one', async () => {
    const h = harness([{ tools: [{ name: 'slow', input: {} }] }, { text: 'Second' }], {
      tools: [slowTool('slow', new Promise(() => {}))],
    });
    await h.conversation.send('first');
    await until(() => h.conversation.turn.phase === 'working');
    const first = h.conversation.turn.turnId;
    await h.conversation.send('instead do this', { stop: true });
    await h.conversation.idle();
    const outcomes = h
      .turns()
      .filter(turn => turn.phase === 'idle')
      .map(turn => turn.last?.outcome);
    expect(outcomes).toEqual(['interrupted', 'completed']);
    const moved = items(h).find(item => item.kind === 'user' && item.text === 'instead do this');
    expect(moved).toMatchObject({ kind: 'user' });
    expect((moved as any).turnId).not.toBe(first);
    expect(userTexts(h.scripted.calls[1]!.prompt).at(-1)).toContain('instead do this');
  });

  it('runs the message even when ending the stopped turn for memory fails', async () => {
    let fail = true;
    const turnEnded = vi.fn(() => {
      if (fail) {
        fail = false;
        throw new Error('git failed');
      }
    });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const h = harness([{ tools: [{ name: 'slow', input: {} }] }, { text: 'Second' }], {
        tools: [slowTool('slow', new Promise(() => {}))],
        turnEnded,
      });
      await h.conversation.send('first');
      await until(() => h.conversation.turn.phase === 'working');
      await h.conversation.send('instead do this', { stop: true });
      await h.conversation.idle();
      const outcomes = h
        .turns()
        .filter(turn => turn.phase === 'idle')
        .map(turn => turn.last?.outcome);
      expect(outcomes).toEqual(['interrupted', 'completed']);
      expect(userTexts(h.scripted.calls[1]!.prompt).at(-1)).toContain('instead do this');
      expect(h.store.pending()).toEqual([]);
      expect(turnEnded).toHaveBeenCalledTimes(2);
    } finally {
      logged.mockRestore();
    }
  });
});

describe('a host restart mid-turn', () => {
  it('closes the cut-off turn as failed with a notice and keeps the history consistent', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'mose-host-')), 'transcript.db');
    const h = harness([{ text: 'Step one', tools: [{ name: 'slow', input: {} }] }], {
      file,
      tools: [slowTool('slow', new Promise(() => {}))],
    });
    await h.conversation.send('long task');
    await until(() => h.conversation.turn.phase === 'working');
    await h.conversation.send('a steer that never arrives');
    // The process "dies" here: nothing more is written. A new host opens the same file.
    const restarted = harness([{ text: 'Continuing' }], { store: new TranscriptStore(file) });
    expect(restarted.store.runningTurns()).toEqual([]);
    const turn = restarted.conversation.turn;
    expect(turn).toMatchObject({ phase: 'idle', last: { outcome: 'failed' } });
    const after = restarted.store.page().items;
    expect(after.filter(item => (item.kind === 'agent' || item.kind === 'tool') && !item.done)).toEqual([]);
    expect(after.at(-1)).toMatchObject({ kind: 'notice', text: expect.stringContaining('restarted') });
    // The model's history ends at a step boundary, and the steered message is kept.
    expect(restarted.store.messages().map(m => m.role)).toEqual(['user', 'user']);
    await restarted.conversation.send('go on');
    await restarted.conversation.idle();
    const prompt = restarted.scripted.calls[0]!.prompt;
    expect(userTexts(prompt).join('|')).toContain('a steer that never arrives');
    expect(promptText(prompt.at(-1))).toContain('cut off when the host restarted');
  });
});

describe('a store write that fails while a turn ends', () => {
  it('ends the turn as failed, keeps the host up, and the next message works', async () => {
    const store = new TranscriptStore(':memory:');
    const endTurn = store.endTurn.bind(store);
    let fail = true;
    store.endTurn = (...args: Parameters<typeof endTurn>) => {
      if (fail) {
        fail = false;
        throw new Error('SQLITE_FULL: database or disk is full');
      }
      endTurn(...args);
    };
    const rejections: unknown[] = [];
    const onRejection = (error: unknown) => rejections.push(error);
    process.on('unhandledRejection', onRejection);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const h = harness([{ text: 'one' }, { text: 'two' }], { store });
      await h.conversation.send('first');
      await until(() => h.conversation.turn.phase === 'idle' && !h.conversation.running);
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(rejections).toEqual([]);
      expect(h.conversation.turn.last).toMatchObject({ outcome: 'failed' });
      expect(logged).toHaveBeenCalled();
      await h.conversation.send('second');
      await h.conversation.idle();
      expect(h.conversation.turn.last).toMatchObject({ outcome: 'completed' });
      expect(h.scripted.calls).toHaveLength(2);
    } finally {
      process.off('unhandledRejection', onRejection);
      logged.mockRestore();
    }
  });

  it('does not leave the turn running, and runs a message sent right after Stop', async () => {
    const db = new TranscriptStore(':memory:');
    const endTurn = db.endTurn.bind(db);
    let fail = true;
    db.endTurn = (...args: Parameters<typeof endTurn>) => {
      if (fail) {
        fail = false;
        throw new Error('SQLITE_BUSY: database is locked');
      }
      endTurn(...args);
    };
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const h = harness([{ tools: [{ name: 'slow', input: {} }] }, { text: 'Second' }], {
        store: db,
        tools: [slowTool('slow', new Promise(() => {}))],
      });
      await h.conversation.send('first');
      await until(() => h.conversation.turn.phase === 'working');
      const first = h.conversation.turn.turnId!;
      const stopping = h.conversation.interrupt();
      await h.conversation.send('right after stop');
      await stopping;
      await h.conversation.idle();
      expect(h.conversation.turn.last).toMatchObject({ outcome: 'completed' });
      expect(userTexts(h.scripted.calls[1]!.prompt).at(-1)).toContain('right after stop');
      expect(h.store.runningTurns()).toEqual([]);
      expect(h.store.pending()).toEqual([]);
      expect(
        h
          .turns()
          .filter(turn => turn.phase === 'idle')
          .map(turn => turn.last?.outcome),
      ).toEqual(['failed', 'completed']);
      expect(first).toBeTruthy();
    } finally {
      logged.mockRestore();
    }
  });

  it('still frees the browser and ends the turn for memory', async () => {
    const store = new TranscriptStore(':memory:');
    store.endTurn = () => {
      throw new Error('SQLITE_FULL: database or disk is full');
    };
    const releaseBrowser = vi.fn();
    const turnEnded = vi.fn();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const h = harness([{ text: 'one' }], { store, releaseBrowser, turnEnded });
      await h.conversation.send('first');
      await until(() => h.conversation.turn.phase === 'idle' && !h.conversation.running);
      const turnId = (items(h)[0] as any).turnId;
      expect(turnId).toBeTruthy();
      expect(releaseBrowser).toHaveBeenCalledWith(turnId);
      expect(turnEnded).toHaveBeenCalledWith(turnId, expect.objectContaining({ dropped: false, startedBy: 'user' }));
    } finally {
      logged.mockRestore();
    }
  });
});

describe('the browser waiting for the user', () => {
  it('takes the browser tools away from the model while it waits', async () => {
    const h = harness([{ text: 'Please sign in' }], {
      tools: [quickTool('browser_navigate'), quickTool('memory_search')],
      browserWaiting: () => true,
    });
    await h.conversation.send('go');
    await h.conversation.idle();
    expect(h.scripted.calls[0]!.tools).toEqual(['memory_search']);
  });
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

describe('what a tool knows about its turn', () => {
  it('has the user texts of the turn, a steered one included, as typed', async () => {
    const release = deferred();
    const seen: { scope?: TurnScope; texts?: readonly string[] } = {};
    const h = harness(
      [{ tools: [{ name: 'slow', input: {} }] }, { tools: [{ name: 'probe', input: {} }] }, { text: 'Done' }],
      { tools: [slowTool('slow', release.promise), probeTool(seen)] },
    );
    await h.conversation.send('  first  ');
    await until(() => h.conversation.turn.phase === 'working');
    await h.conversation.send('also this');
    await h.conversation.idle();
    expect(seen.scope).toMatchObject({ conversation: 'main', startedBy: 'user' });
    expect(seen.texts).toEqual(['first', 'also this']);
  });

  it('has no user texts in a turn the host started', async () => {
    const seen: { scope?: TurnScope; texts?: readonly string[] } = {};
    const h = harness([{ tools: [{ name: 'probe', input: {} }] }, { text: 'Checked' }], {
      tools: [probeTool(seen)],
    });
    const origin = { kind: 'review' } as const;
    const start = h.conversation.startHost({ text: '', context: 'A scheduled check-in.', origin });
    const turnId = 'turnId' in start ? start.turnId : undefined;
    expect(turnId).toBeTruthy();
    // One turn at a time: a second host turn is refused while the first runs.
    expect(h.conversation.startHost({ text: '', context: 'Another.', origin })).toEqual({ refused: 'busy' });
    await h.conversation.idle();
    expect(seen.scope).toMatchObject({ turnId, startedBy: 'host' });
    expect(seen.texts).toEqual([]);
    expect(items(h).filter(item => item.kind === 'user')).toEqual([]);
    expect(h.conversation.turn.last).toMatchObject({ outcome: 'completed' });
  });

  it('records in the transcript that the turn used the browser', async () => {
    const browserUsed = vi.fn();
    const h = harness(
      [{ tools: [{ name: 'browser_navigate', input: {} }] }, { text: 'Seen' }, { text: 'No browser this time' }],
      { tools: [quickTool('browser_navigate')], browserUsed },
    );
    await h.conversation.send('look it up');
    await h.conversation.idle();
    const first = h.conversation.turn.last!;
    const browsing = (items(h).find(item => item.kind === 'user') as any).turnId;
    expect(first.outcome).toBe('completed');
    await h.conversation.send('just talk');
    await h.conversation.idle();
    expect(h.store.browserTurns()).toEqual(new Set([browsing]));
    expect(browserUsed).toHaveBeenCalledWith(browsing);
  });
});

describe('token usage', () => {
  it('reports every model call of a turn with the turn it belongs to and the chat model it ran on', async () => {
    const used: [string, unknown, unknown][] = [];
    const h = harness([{ tools: [{ name: 'quick', input: {} }] }, { text: 'done' }], {
      tools: [quickTool('quick')],
      modelUsed: (turnId, usage, source) => used.push([turnId, usage, source]),
    });
    await h.conversation.send('go');
    await h.conversation.idle();
    const turnId = h.store.lastTurn()?.id;
    const source = { use: 'chat', model: 'test/scripted' };
    expect(used).toEqual([
      [turnId, { input: 100, cached: 0, output: 5, reasoning: 0 }, source],
      [turnId, { input: 200, cached: 0, output: 5, reasoning: 0 }, source],
    ]);
  });
});

describe('a step over the context budget', () => {
  it('reports how many messages fitToBudget left out', async () => {
    const steps: Parameters<TurnEvents['stepEnded']>[0][] = [];
    const big = 'word '.repeat(4000);
    const h = harness([{ text: 'one' }, { text: 'two' }], {
      contextBudget: 3000,
      run: run =>
        runTurn({
          ...run,
          events: {
            ...run.events,
            stepEnded: info => {
              steps.push(info);
              run.events.stepEnded(info);
            },
          },
        }),
    });
    await h.conversation.send('short');
    await h.conversation.idle();
    expect(steps).toEqual([
      {
        toolCalls: false,
        inputTokens: 100,
        droppedMessages: 0,
        usage: { input: 100, cached: 0, output: 5, reasoning: 0 },
      },
    ]);
    await h.conversation.send(big);
    await h.conversation.idle();
    expect(steps.at(-1)?.droppedMessages).toBe(2);
  });
});
