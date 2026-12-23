// A turn the host starts itself (Conversation.startHost): its hidden input, its header, its answer, keep() dropping
// it (and what a drop takes back), the user joining it (live, for its tools), a hand-back after it, waiting for a slot
// (its header, Stop), a restart while it waits, host notes (keys, cap, taken when a turn starts), userActive and
// refusals.
import { type ChatItem, MAIN } from '@mose/protocol';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { Conversation } from '../../src/chat/conversation.ts';
import { TURN_TITLE_MAX, type TurnEndInfo } from '../../src/chat/conversation-deps.ts';
import { MAX_HOST_NOTES } from '../../src/chat/host-run.ts';
import type { HostTurnRequest, HostTurnResult, TurnOrigin } from '../../src/chat/host-turn.ts';
import { TranscriptStore } from '../../src/chat/transcript.ts';
import { userMessage } from '../../src/chat/turn-input.ts';
import type { HostTool, TurnScope } from '../../src/tools/host-tool.ts';
import { conversationsHarness, harness, quickTool, slowTool } from './helpers/harness.ts';
import { deferred, promptText, scriptedModel, until } from './helpers/scripted-model.ts';

const ORIGIN: TurnOrigin = { kind: 'schedule', scheduleId: 's1', runId: 'r1' };
const HIDDEN = 'Check the price page and report what changed.';

function request(over: Partial<HostTurnRequest> = {}): HostTurnRequest {
  return { text: HIDDEN, origin: ORIGIN, ...over };
}

function started(start: ReturnType<ReturnType<typeof harness>['conversation']['startHost']>) {
  if (!('turnId' in start)) throw new Error(`refused: ${start.refused}`);
  return start;
}

const header = (): ChatItem => ({
  id: 'run-r1',
  kind: 'run',
  scheduleId: 's1',
  title: 'Price watch',
  turnId: '',
  at: new Date().toISOString(),
  n: 1,
});

/** A tool that records its turn's scope. */
function probeTool(seen: { scope?: TurnScope }): HostTool {
  return {
    name: 'probe',
    description: 'Records the turn scope',
    inputSchema: z.object({}).passthrough(),
    execute: async (_input, { scope }) => {
      seen.scope = scope;
      return { success: true, content: [{ type: 'text', text: 'probed' }] };
    },
  };
}

const userTexts = (prompt: any[]) => prompt.filter(m => m.role === 'user').map(promptText);

describe('a host turn', () => {
  it('runs on the background model, and a user turn on the chat model; usage counts each under its use', async () => {
    const background = scriptedModel([{ text: 'Checked in the background.' }]);
    const used: unknown[] = [];
    const h = harness([{ text: 'Hi.' }], {
      backgroundModel: () => ({ id: 'test/background', model: background.model, service: 's-7f3a' }),
      modelUsed: (_turnId, _usage, source) => used.push(source),
    });
    const result = await started(h.conversation.startHost(request())).done;
    expect(result.answer).toBe('Checked in the background.');
    expect(background.calls).toHaveLength(1);
    expect(h.scripted.calls).toHaveLength(0);
    expect(used).toEqual([{ use: 'background', service: 's-7f3a', model: 'test/background' }]);
    await h.conversation.send('hello');
    await until(() => h.scripted.calls.length === 1);
    expect(background.calls).toHaveLength(1);
    await until(() => used.length === 2);
    expect(used[1]).toEqual({ use: 'chat', model: 'test/scripted' });
  });

  it('sends its hidden input to the model only, shows its header and returns its answer', async () => {
    const seen: { scope?: TurnScope } = {};
    const h = harness(
      [{ text: 'Looking.', tools: [{ name: 'probe', input: {} }] }, { text: 'The price fell to $9.' }],
      {
        tools: [probeTool(seen)],
      },
    );
    const { turnId, done } = started(
      h.conversation.startHost(request({ context: 'Last price: $12.', header: header() })),
    );
    const result = await done;
    expect(result).toEqual<HostTurnResult>({
      turnId,
      outcome: 'completed',
      answer: 'The price fell to $9.',
      userJoined: false,
      dropped: false,
    });
    // The model got the hidden text with its context; pages and items never show it.
    const sentToModel = userTexts(h.scripted.calls[0]!.prompt).join('\n');
    expect(sentToModel).toContain(HIDDEN);
    expect(sentToModel).toContain('<context>Last price: $12.</context>');
    expect(JSON.stringify(h.sent)).not.toContain(HIDDEN);
    expect(JSON.stringify(h.store.page().items)).not.toContain(HIDDEN);
    expect(h.store.page().items.filter(item => item.kind === 'user')).toEqual([]);
    // Stored as a model message, so the next turn has it.
    expect(promptText(h.store.messages()[0])).toContain(HIDDEN);
    // The header went to pages first, stamped with the turn.
    const first = h.sent.find(message => message.t === 'chat.item');
    expect(first).toMatchObject({ item: { id: 'run-r1', kind: 'run', turnId } });
    expect(h.store.item('run-r1')).toMatchObject({ turnId });
    expect(seen.scope).toMatchObject({ turnId, startedBy: 'host', origin: ORIGIN });
  });

  it('answers empty when the turn has no final answer', async () => {
    const h = harness([{ error: new Error('provider down') }]);
    const result = await started(h.conversation.startHost(request())).done;
    expect(result).toMatchObject({ outcome: 'failed', answer: '', dropped: false });
  });

  it('is dropped when keep says no: no messages, items, index or unread, and pages get the conversation again', async () => {
    const messageDone = vi.fn();
    const turnEnding = vi.fn();
    const turnEnded = vi.fn();
    const h = harness([{ text: 'Hi' }, { text: 'Nothing new.' }], { messageDone, turnEnding, turnEnded });
    await h.conversation.send('hello');
    await h.conversation.idle();
    const before = { messages: h.store.messages(), items: h.store.page().items };
    messageDone.mockClear();
    const keep = vi.fn((result: HostTurnResult) => result.answer !== 'Nothing new.');
    const { turnId, done } = started(h.conversation.startHost(request({ header: header(), keep })));
    const result = await done;
    expect(keep).toHaveBeenCalledWith(expect.objectContaining({ turnId, answer: 'Nothing new.', dropped: false }));
    expect(result).toMatchObject({ dropped: true, answer: 'Nothing new.' });
    expect(h.store.messages()).toEqual(before.messages);
    expect(h.store.page().items).toEqual(before.items);
    expect(h.db.lastTurn(MAIN)?.id).not.toBe(turnId);
    expect(messageDone).not.toHaveBeenCalled();
    expect(turnEnding).toHaveBeenLastCalledWith(turnId, { dropped: true });
    expect(turnEnded).toHaveBeenLastCalledWith(turnId, {
      dropped: true,
      startedBy: 'host',
      origin: ORIGIN,
      outcome: 'completed',
      answer: 'Nothing new.',
      title: '',
    });
    // The last thing pages got is the conversation without the run.
    const reset = h.sent.findLast(message => message.t === 'chat.reset');
    expect(reset).toMatchObject({ items: before.items });
    expect(h.sent.indexOf(reset!)).toBeGreaterThan(h.sent.findLastIndex(message => message.t === 'chat.turn'));
  });

  it('reads the answer with its message breaks as paragraph breaks; the stored message keeps them', async () => {
    const turnEnded = vi.fn();
    const said = 'Price fell.\n<message_break/>\nWant me to watch it?';
    const h = harness([{ text: said }], { turnEnded });
    const keep = vi.fn(() => true);
    const { turnId, done } = started(h.conversation.startHost(request({ header: header(), keep })));
    const result = await done;
    expect(result.answer).toBe('Price fell.\n\nWant me to watch it?');
    expect(turnEnded.mock.calls.at(-1)).toEqual([turnId, expect.objectContaining({ answer: result.answer })]);
    expect(h.store.page().items).toContainEqual(expect.objectContaining({ kind: 'agent', text: said }));
  });

  it('reports a kept turn’s answer once kept (search index, topic unread)', async () => {
    const messageDone = vi.fn();
    const h = conversationsHarness([{ text: 'Hi' }, { text: 'Price fell.' }], {
      wiring: () => ({ messageDone }),
    });
    const topic = h.conversations.createTopic('watch prices');
    await topic.send('watch prices');
    await topic.idle();
    h.conversations.markRead(topic.id);
    messageDone.mockClear();
    const result = await started(topic.startHost(request({ keep: () => true }))).done;
    expect(result.dropped).toBe(false);
    expect(messageDone).toHaveBeenCalledWith(expect.objectContaining({ kind: 'agent', text: 'Price fell.' }));
    expect(h.store.conversation(topic.id)?.unread).toBe(true);
  });

  it('leaves a topic read when it is dropped', async () => {
    const h = conversationsHarness([{ text: 'Hi' }, { error: new Error('down') }]);
    const topic = h.conversations.createTopic('watch prices');
    await topic.send('watch prices');
    await topic.idle();
    h.conversations.markRead(topic.id);
    const result = await started(topic.startHost(request({ keep: () => false }))).done;
    expect(result).toMatchObject({ outcome: 'failed', dropped: true });
    expect(h.store.conversation(topic.id)?.unread).toBe(false);
  });

  it('is kept once the user writes into it, and is theirs too', async () => {
    const release = deferred();
    const h = harness([{ tools: [{ name: 'slow', input: {} }] }, { text: 'Done, and noted.' }], {
      tools: [slowTool('slow', release.promise)],
    });
    const keep = vi.fn(() => false);
    const { turnId, done } = started(h.conversation.startHost(request({ keep })));
    await until(() => h.conversation.turn.phase === 'working');
    expect(h.conversation.userActive()).toBe(false);
    await h.conversation.send('also check the other shop');
    expect(h.conversation.userActive()).toBe(true);
    release.resolve();
    const result = await done;
    expect(keep).not.toHaveBeenCalled();
    expect(result).toMatchObject({ userJoined: true, dropped: false, answer: 'Done, and noted.' });
    expect(h.store.page().items.find(item => item.kind === 'user')).toMatchObject({ turnId });
  });

  it('becomes the user’s turn when they write while it waits for a slot, and keeps its origin until then', async () => {
    const release = deferred();
    const seen: { scope?: TurnScope } = {};
    const h = conversationsHarness(
      [{ tools: [{ name: 'slow', input: {} }] }, { text: 'a done' }, { tools: [{ name: 'probe', input: {} }] }],
      { maxTopicTurns: 1, tools: [slowTool('slow', release.promise), probeTool(seen)] },
    );
    const a = h.conversations.createTopic('a');
    await a.send('a');
    await until(() => a.turn.phase === 'working');
    const b = h.conversations.createTopic('b');
    const { turnId, done } = started(b.startHost(request()));
    expect(b.busy).toBe(true);
    // Waiting for the slot: its input is pending with its origin (a restart sees it is the host's).
    expect(h.store.forConversation(b.id).pending()).toEqual([expect.objectContaining({ turnId, origin: ORIGIN })]);
    expect(b.userActive()).toBe(false);
    release.resolve();
    const result = await done;
    expect(result).toMatchObject({ turnId, userJoined: false });
    expect(seen.scope).toMatchObject({ conversation: b.id, turnId, startedBy: 'host', origin: ORIGIN });
  });

  it('waiting for a slot, the user writing into it makes it theirs (no origin)', async () => {
    const release = deferred();
    const seen: { scope?: TurnScope } = {};
    const h = conversationsHarness(
      [{ tools: [{ name: 'slow', input: {} }] }, { text: 'a done' }, { tools: [{ name: 'probe', input: {} }] }],
      { maxTopicTurns: 1, tools: [slowTool('slow', release.promise), probeTool(seen)] },
    );
    const a = h.conversations.createTopic('a');
    await a.send('a');
    await until(() => a.turn.phase === 'working');
    const b = h.conversations.createTopic('b');
    const { done } = started(b.startHost(request({ keep: () => false })));
    await b.send('me too');
    expect(b.userActive()).toBe(true);
    release.resolve();
    expect(await done).toMatchObject({ userJoined: true, dropped: false });
    expect(seen.scope?.startedBy).toBe('user');
    expect(seen.scope?.origin).toBeUndefined();
  });

  it('stopped while it waits for a slot and nobody wrote into it: dropped, no hidden input left, notes kept', async () => {
    const release = deferred();
    const h = conversationsHarness([{ tools: [{ name: 'slow', input: {} }] }, { text: 'a done' }, { text: 'b' }], {
      maxTopicTurns: 1,
      tools: [slowTool('slow', release.promise)],
    });
    const a = h.conversations.createTopic('a');
    await a.send('a');
    await until(() => a.turn.phase === 'working');
    const b = h.conversations.createTopic('b');
    b.hostNote('A reminder went off.');
    const keep = vi.fn(() => true);
    const { done } = started(b.startHost(request({ header: header(), keep })));
    await b.interrupt();
    expect(await done).toMatchObject({ outcome: 'interrupted', dropped: true, answer: '' });
    expect(keep).not.toHaveBeenCalled();
    const store = h.store.forConversation(b.id);
    expect(store.messages()).toEqual([]);
    expect(store.pending()).toEqual([]);
    expect(store.hasItem('run-r1')).toBe(false);
    expect(b.busy).toBe(false);
    release.resolve();
    await h.conversations.idle();
    // The next turn there carries the note, and no hidden brief.
    await b.send('hello');
    await b.idle();
    const sent = userTexts(h.scripted.calls.at(-1)!.prompt);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('<context>A reminder went off.</context>');
    expect(sent.join(' ')).not.toContain(HIDDEN);
  });

  it('shows its header as it is accepted, so a message sent while it waits lands below it', async () => {
    const release = deferred();
    const h = conversationsHarness([{ tools: [{ name: 'slow', input: {} }] }, { text: 'a done' }, { text: 'b done' }], {
      maxTopicTurns: 1,
      tools: [slowTool('slow', release.promise)],
    });
    const a = h.conversations.createTopic('a');
    await a.send('a');
    await until(() => a.turn.phase === 'working');
    const b = h.conversations.createTopic('b');
    const { turnId, done } = started(b.startHost(request({ header: header() })));
    // Already shown and stored, stamped with its turn, though the turn waits for a slot.
    expect(h.store.forConversation(b.id).item('run-r1')).toMatchObject({ turnId });
    expect(h.sent.some(m => m.t === 'chat.item' && m.item.id === 'run-r1')).toBe(true);
    await b.send('me too');
    release.resolve();
    await done;
    const kinds = h.store
      .forConversation(b.id)
      .page()
      .items.map(item => item.kind);
    expect(kinds).toEqual(['run', 'user', 'agent']);
  });
});

describe('how a turn ended (TurnEndInfo)', () => {
  const LONG = `Please   look up the
fastest train from Shanghai to Beijing tomorrow morning, and compare it with flights ${'x'.repeat(40)}`;

  it('a user turn: theirs, no origin, its answer, its first message (whole, and as a one-line title of at most 80) and its steps', async () => {
    const turnEnded = vi.fn();
    const h = harness([{ text: 'Looking.', tools: [{ name: 'quick', input: {} }] }, { text: 'The G1 at 7:00.' }], {
      tools: [quickTool('quick')],
      turnEnded,
    });
    await h.conversation.send(LONG);
    await h.conversation.idle();
    const turnId = h.db.lastTurn(MAIN)!.id;
    const info: TurnEndInfo = turnEnded.mock.calls[0]![1];
    expect(turnEnded.mock.calls[0]![0]).toBe(turnId);
    expect(info).toEqual<TurnEndInfo>({
      dropped: false,
      startedBy: 'user',
      outcome: 'completed',
      answer: 'The G1 at 7:00.',
      title: `${'Please look up the fastest train from Shanghai to Beijing tomorrow morning, and'}…`,
      request: LONG,
      steps: [
        {
          id: `${turnId}-t-call-1-0`,
          tool: 'quick',
          done: true,
          success: true,
          presentation: { title: 'Tool step', status: 'done' },
        },
      ],
    });
    expect(info.title).toHaveLength(TURN_TITLE_MAX);
  });

  it('a failed user turn: its detail, no answer', async () => {
    const turnEnded = vi.fn();
    const h = harness([{ error: new Error('provider down') }], { turnEnded });
    await h.conversation.send('hello');
    await h.conversation.idle();
    expect(turnEnded.mock.calls[0]![1]).toMatchObject({
      dropped: false,
      startedBy: 'user',
      outcome: 'failed',
      detail: expect.stringContaining('provider down'),
      answer: '',
      title: 'hello',
    });
  });

  it('a kept host turn: the host’s, its origin, its answer, no title', async () => {
    const turnEnded = vi.fn();
    const h = harness([{ text: 'Price fell to $9.' }], { turnEnded });
    const { turnId, done } = started(h.conversation.startHost(request({ header: header(), keep: () => true })));
    await done;
    expect(turnEnded).toHaveBeenCalledWith(turnId, {
      dropped: false,
      startedBy: 'host',
      origin: ORIGIN,
      outcome: 'completed',
      answer: 'Price fell to $9.',
      title: '',
    });
  });

  it('a dropped run: its answer though its messages are gone', async () => {
    const turnEnded = vi.fn();
    const h = harness([{ text: 'Nothing new.' }], { turnEnded });
    const { turnId, done } = started(h.conversation.startHost(request({ keep: () => false })));
    expect(await done).toMatchObject({ dropped: true });
    expect(turnEnded).toHaveBeenCalledWith(turnId, {
      dropped: true,
      startedBy: 'host',
      origin: ORIGIN,
      outcome: 'completed',
      answer: 'Nothing new.',
      title: '',
    });
  });

  it('a host turn the user wrote into: theirs, no origin, their message as the title', async () => {
    const release = deferred();
    const turnEnded = vi.fn();
    const h = harness([{ tools: [{ name: 'slow', input: {} }] }, { text: 'Done, and noted.' }], {
      tools: [slowTool('slow', release.promise)],
      turnEnded,
    });
    const { turnId, done } = started(h.conversation.startHost(request()));
    await until(() => h.conversation.turn.phase === 'working');
    await h.conversation.send('also check the other shop');
    release.resolve();
    await done;
    expect(turnEnded).toHaveBeenCalledWith(turnId, {
      dropped: false,
      startedBy: 'user',
      outcome: 'completed',
      answer: 'Done, and noted.',
      title: 'also check the other shop',
      request: 'also check the other shop',
      steps: [expect.objectContaining({ tool: 'slow', done: true })],
    });
  });
});

describe('the user writing into a running host turn', () => {
  it('makes it theirs for its tools at once: startedBy, origin and userTexts follow', async () => {
    const release = deferred();
    const live: { scope?: TurnScope } = {};
    const seen: { scope?: TurnScope; texts?: readonly string[] } = {};
    const slow = slowTool('slow', release.promise);
    const watching: HostTool = {
      ...slow,
      execute: async (input, call) => {
        live.scope = call.scope;
        return slow.execute(input, call);
      },
    };
    const probe: HostTool = {
      ...probeTool(seen),
      execute: async (_input, { scope }) => {
        seen.scope = scope;
        seen.texts = scope.userTexts();
        return { success: true, content: [{ type: 'text', text: 'probed' }] };
      },
    };
    const h = harness(
      [{ tools: [{ name: 'slow', input: {} }] }, { tools: [{ name: 'probe', input: {} }] }, { text: 'Noted.' }],
      { tools: [watching, probe] },
    );
    const { done } = started(h.conversation.startHost(request()));
    await until(() => live.scope !== undefined);
    expect(live.scope).toMatchObject({ startedBy: 'host', origin: ORIGIN });
    expect(live.scope!.userTexts()).toEqual([]);
    await h.conversation.send('remember that I prefer the cheaper shop');
    // The same scope says so at once.
    expect(live.scope!.startedBy).toBe('user');
    expect(live.scope!.origin).toBeUndefined();
    // What started it stays known: tools that act on the user's own words still refuse.
    expect(live.scope!.startedAs).toEqual(ORIGIN);
    expect(live.scope!.userTexts()).toEqual(['remember that I prefer the cheaper shop']);
    release.resolve();
    expect(await done).toMatchObject({ userJoined: true });
    expect(seen.scope?.startedBy).toBe('user');
    expect(seen.scope?.origin).toBeUndefined();
    expect(seen.texts).toEqual(['remember that I prefer the cheaper shop']);
  });
});

describe('a hand-back after a host turn', () => {
  it('continues as the host’s turn, with its origin, when nobody wrote into it', async () => {
    const seen: { scope?: TurnScope } = {};
    const h = harness(
      [{ text: 'Blocked by a CAPTCHA.' }, { tools: [{ name: 'probe', input: {} }] }, { text: 'Done' }],
      {
        tools: [probeTool(seen)],
      },
    );
    await started(h.conversation.startHost(request())).done;
    h.conversation.resumeAfterHandback('The user handed the browser back.');
    await h.conversation.idle();
    expect(seen.scope).toMatchObject({ startedBy: 'host', origin: ORIGIN, startedAs: ORIGIN });
    expect(seen.scope!.userTexts()).toEqual([]);
  });

  it('carries that turn’s keep, and is marked continued (whoever started it has finished with it)', async () => {
    const turnEnded = vi.fn();
    const h = harness([{ text: 'Blocked by a CAPTCHA.' }, { text: 'NO_REPLY' }], { turnEnded });
    const keep = vi.fn((r: HostTurnResult) => r.answer !== 'NO_REPLY');
    const first = await started(h.conversation.startHost(request({ origin: { kind: 'review' }, keep }))).done;
    expect(first).toMatchObject({ dropped: false });
    expect(first).not.toHaveProperty('continued');
    h.conversation.resumeAfterHandback('The user handed the browser back.');
    await h.conversation.idle();
    expect(keep).toHaveBeenLastCalledWith(expect.objectContaining({ answer: 'NO_REPLY', continued: true }));
    expect(turnEnded).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ dropped: true, continued: true, origin: { kind: 'review' }, startedBy: 'host' }),
    );
    // The quiet continuation is gone; the turn before it stays.
    const said = h.store.page().items.flatMap(item => (item.kind === 'agent' ? [item.text] : []));
    expect(said).toEqual(['Blocked by a CAPTCHA.']);
  });

  it('is the user’s turn after a turn of theirs, or a host turn they wrote into', async () => {
    const release = deferred();
    const seen: { scope?: TurnScope } = {};
    const h = harness(
      [
        { text: 'Hi' },
        { tools: [{ name: 'probe', input: {} }] },
        { text: 'ok' },
        { tools: [{ name: 'slow', input: {} }] },
        { text: 'joined' },
        { tools: [{ name: 'probe', input: {} }] },
        { text: 'ok' },
      ],
      { tools: [probeTool(seen), slowTool('slow', release.promise)] },
    );
    await h.conversation.send('hi');
    await h.conversation.idle();
    h.conversation.resumeAfterHandback('The user handed the browser back.');
    await h.conversation.idle();
    expect(seen.scope?.startedBy).toBe('user');
    expect(seen.scope?.origin).toBeUndefined();
    const { done } = started(h.conversation.startHost(request()));
    await until(() => h.conversation.turn.phase === 'working');
    await h.conversation.send('me too');
    release.resolve();
    const joined = await done;
    h.conversation.resumeAfterHandback('The user handed the browser back.');
    await h.conversation.idle();
    const resumed = h.db.lastTurn(MAIN)!.id;
    expect(resumed).not.toBe(joined.turnId);
    expect(seen.scope).toMatchObject({ turnId: resumed, startedBy: 'user' });
    expect(seen.scope?.origin).toBeUndefined();
  });
});

describe('a dropped host turn', () => {
  it('takes away the notices posted while it ran', async () => {
    let conversation!: Conversation;
    const noticing: HostTool = {
      name: 'notify',
      description: 'Posts a notice',
      inputSchema: z.object({}).passthrough(),
      execute: async () => {
        conversation.notice('The browser restarted.');
        return { success: true, content: [{ type: 'text', text: 'ok' }] };
      },
    };
    const h = harness([{ tools: [{ name: 'notify', input: {} }] }, { text: 'Nothing new.' }, { text: 'Kept.' }], {
      tools: [noticing],
    });
    conversation = h.conversation;
    // Outside a host turn a notice stays.
    h.conversation.notice('Before the run.');
    const result = await started(h.conversation.startHost(request({ keep: () => false }))).done;
    expect(result.dropped).toBe(true);
    expect(h.store.page().items.map(item => ('text' in item ? item.text : item.kind))).toEqual(['Before the run.']);
  });
});

describe('a dropped host turn’s document cards', () => {
  it('are taken away with it, and leave the topic read', async () => {
    let topic!: Conversation;
    const writing: HostTool = {
      name: 'doc',
      description: 'Posts a document card',
      inputSchema: z.object({}).passthrough(),
      execute: async (_input, { scope }) => {
        const at = new Date().toISOString();
        const card: ChatItem = {
          id: 'doc-1',
          kind: 'doc',
          docId: 'Plan.md',
          title: 'Plan',
          summary: '',
          updatedAt: at,
        };
        topic.post(card, scope.turnId);
        return { success: true, content: [{ type: 'text', text: 'ok' }] };
      },
    };
    const h = conversationsHarness(
      [{ text: 'Hi' }, { tools: [{ name: 'doc', input: {} }] }, { text: 'Nothing new.' }],
      {
        tools: [writing],
      },
    );
    topic = h.conversations.createTopic('watch prices');
    await topic.send('watch prices');
    await topic.idle();
    h.conversations.markRead(topic.id);
    const before = topic.snapshot().items;
    const result = await started(topic.startHost(request({ keep: () => false }))).done;
    expect(result.dropped).toBe(true);
    expect(topic.snapshot().items).toEqual(before);
    expect(h.store.conversation(topic.id)?.unread).toBe(false);
  });
});

describe('a restart while a host turn waits', () => {
  it('loses no host notes and leaves no header: notes are taken only when a turn starts', async () => {
    const release = deferred();
    const store = new TranscriptStore(':memory:');
    const first = conversationsHarness([{ tools: [{ name: 'slow', input: {} }] }], {
      store,
      maxTopicTurns: 1,
      tools: [slowTool('slow', release.promise)],
    });
    const a = first.conversations.createTopic('a');
    await a.send('a');
    await until(() => a.turn.phase === 'working');
    const b = first.conversations.createTopic('b');
    b.hostNote('A reminder went off.');
    started(b.startHost(request({ header: header() })));
    expect(store.forConversation(b.id).hasItem('run-r1')).toBe(true);
    // The host stops here (its promises die with it); a new process opens the same transcript.
    const second = conversationsHarness([{ text: 'hello back' }], { store });
    const again = second.conversations.get(b.id)!;
    await second.conversations.idle();
    expect(store.forConversation(b.id).pending()).toEqual([]);
    expect(store.forConversation(b.id).hasItem('run-r1')).toBe(false);
    await again.send('hello');
    await again.idle();
    const sent = userTexts(second.scripted.calls[0]!.prompt);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('<context>A reminder went off.</context>');
    release.resolve();
  });

  it('drops a host turn nobody wrote into: nothing runs, nothing stays', async () => {
    const store = new TranscriptStore(':memory:');
    const main = store.forConversation(MAIN);
    main.addPending({ id: 'in-1', turnId: 'host-turn', message: userMessage(HIDDEN), origin: ORIGIN });
    const h = harness([], { store });
    await h.conversation.idle();
    expect(h.scripted.calls).toEqual([]);
    expect(main.pending()).toEqual([]);
    expect(main.messages()).toEqual([]);
    expect(h.conversation.busy).toBe(false);
  });

  it('queues a host turn the user wrote into again, as theirs', async () => {
    const store = new TranscriptStore(':memory:');
    const main = store.forConversation(MAIN);
    main.addPending({ id: 'in-1', turnId: 'joined', message: userMessage(HIDDEN), origin: ORIGIN });
    main.upsertItem({ id: 'in-2', kind: 'user', text: 'me too', at: new Date().toISOString(), turnId: 'joined' });
    main.addPending({ id: 'in-2', turnId: 'joined', message: userMessage('me too') });
    const h = harness([{ text: 'Both done' }], { store });
    await h.conversation.idle();
    const sent = userTexts(h.scripted.calls[0]!.prompt);
    expect(sent[0]).toContain(HIDDEN);
    expect(sent[1]).toContain('me too');
    expect(main.pending()).toEqual([]);
  });
});

describe('host notes', () => {
  it('ride once on the next turn’s first input', async () => {
    const h = harness([{ text: 'one' }, { text: 'two' }]);
    h.conversation.hostNote('You reminded the user to drink water at 10:00; do not remind them again.');
    await h.conversation.send('hi');
    await h.conversation.idle();
    await h.conversation.send('and now');
    await h.conversation.idle();
    const first = userTexts(h.scripted.calls[0]!.prompt);
    const second = userTexts(h.scripted.calls[1]!.prompt);
    expect(first.at(-1)).toMatch(/^hi <context>You reminded the user to drink water.*<\/context> <context>User local/);
    expect(second.at(-1)).not.toContain('drink water');
    expect(second.filter(text => text.includes('drink water'))).toHaveLength(1);
  });

  it('are not taken by a message steered into a running turn', async () => {
    const release = deferred();
    const h = harness([{ tools: [{ name: 'slow', input: {} }] }, { text: 'one' }, { text: 'two' }], {
      tools: [slowTool('slow', release.promise)],
    });
    await h.conversation.send('first');
    await until(() => h.conversation.turn.phase === 'working');
    h.conversation.hostNote('A reminder went off.');
    await h.conversation.send('steered');
    release.resolve();
    await h.conversation.idle();
    await h.conversation.send('next');
    await h.conversation.idle();
    const last = userTexts(h.scripted.calls.at(-1)!.prompt);
    expect(last.at(-1)).toContain('<context>A reminder went off.</context>');
    expect(last.filter(text => text.includes('A reminder went off.'))).toHaveLength(1);
  });

  it('go back to waiting when the host turn that took them is dropped', async () => {
    const h = harness([{ text: 'Nothing new.' }, { text: 'ok' }]);
    h.conversation.hostNote('A reminder went off.');
    const first = await started(h.conversation.startHost(request({ keep: () => false }))).done;
    expect(first.dropped).toBe(true);
    expect(userTexts(h.scripted.calls[0]!.prompt).join(' ')).toContain('A reminder went off.');
    await h.conversation.send('hi');
    await h.conversation.idle();
    const sent = userTexts(h.scripted.calls[1]!.prompt);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('<context>A reminder went off.</context>');
  });
});

describe('host notes with keys and a cap', () => {
  it('keep only the newest note per key, and the newest MAX_HOST_NOTES in all', async () => {
    const h = harness([{ text: 'one' }, { text: 'two' }]);
    h.conversation.hostNote('Water reminder at 10:00.', 's1');
    h.conversation.hostNote('Stretch reminder at 10:30.', 's2');
    h.conversation.hostNote('Water reminder at 11:00.', 's1');
    await h.conversation.send('hi');
    await h.conversation.idle();
    const sent = userTexts(h.scripted.calls[0]!.prompt).join(' ');
    expect(sent).not.toContain('Water reminder at 10:00.');
    expect(sent).toContain('Stretch reminder at 10:30.');
    expect(sent).toContain('Water reminder at 11:00.');
    for (let n = 1; n <= MAX_HOST_NOTES + 5; n++) h.conversation.hostNote(`note ${n}.`);
    await h.conversation.send('again');
    await h.conversation.idle();
    const last = userTexts(h.scripted.calls[1]!.prompt).at(-1)!;
    expect(last.match(/<context>note \d+\.<\/context>/g)).toHaveLength(MAX_HOST_NOTES);
    expect(last).not.toContain('<context>note 5.</context>');
    expect(last).toContain('<context>note 6.</context>');
    expect(last).toContain(`<context>note ${MAX_HOST_NOTES + 5}.</context>`);
  });

  it('given back by a dropped turn, yield to a newer note with the same key', async () => {
    let conversation!: Conversation;
    const noting: HostTool = {
      name: 'note',
      description: 'Adds a host note',
      inputSchema: z.object({}).passthrough(),
      execute: async () => {
        conversation.hostNote('Water reminder at 11:00.', 's1');
        return { success: true, content: [{ type: 'text', text: 'ok' }] };
      },
    };
    const h = harness([{ tools: [{ name: 'note', input: {} }] }, { text: 'Nothing new.' }, { text: 'ok' }], {
      tools: [noting],
    });
    conversation = h.conversation;
    h.conversation.hostNote('Water reminder at 10:00.', 's1');
    h.conversation.hostNote('Unkeyed.');
    expect((await started(h.conversation.startHost(request({ keep: () => false }))).done).dropped).toBe(true);
    await h.conversation.send('hi');
    await h.conversation.idle();
    const sent = userTexts(h.scripted.calls.at(-1)!.prompt).at(-1)!;
    expect(sent).not.toContain('10:00');
    expect(sent).toContain('<context>Unkeyed.</context> <context>Water reminder at 11:00.</context>');
  });
});

describe('posting an item', () => {
  it('shows and stores it, and a topic turns unread and moves up', async () => {
    const h = conversationsHarness([{ text: 'ok' }]);
    const topic = h.conversations.createTopic('water');
    await topic.send('remind me');
    await topic.idle();
    h.conversations.markRead(topic.id);
    const item: ChatItem = {
      id: 'reminder-1',
      kind: 'reminder',
      scheduleId: 's1',
      title: 'Water',
      text: 'Drink water',
      at: new Date().toISOString(),
    };
    topic.post(item);
    expect(h.sent.at(-2)).toEqual({ t: 'chat.item', item, conversation: topic.id });
    expect(h.store.forConversation(topic.id).item('reminder-1')).toEqual(item);
    expect(h.store.conversation(topic.id)?.unread).toBe(true);
  });

  it('landed marks a topic but never main unread', () => {
    const h = conversationsHarness([]);
    const topic = h.conversations.createTopic('t');
    h.conversations.landed(topic.id, { unread: true });
    h.conversations.landed(MAIN, { unread: true });
    expect(h.store.conversation(topic.id)?.unread).toBe(true);
    expect(h.store.conversation(MAIN)?.unread).toBe(false);
  });
});

describe('userActive', () => {
  it('holds for 2 minutes after the user wrote, also across a restart', async () => {
    let now = Date.now();
    const store = new TranscriptStore(':memory:');
    const h = harness([{ text: 'ok' }], { store, now: () => now });
    expect(h.conversation.userActive()).toBe(false);
    await h.conversation.send('hi');
    await h.conversation.idle();
    now += 60_000;
    expect(h.conversation.userActive()).toBe(true);
    // A new process reads when the user last wrote from the history.
    const again = harness([], { store, now: () => now });
    expect(again.conversation.userActive()).toBe(true);
    now += 61_000;
    expect(h.conversation.userActive()).toBe(false);
    expect(again.conversation.userActive()).toBe(false);
  });

  it('holds while a user turn runs and while the browser waits here, not while only a host turn runs', async () => {
    const release = deferred();
    let waiting = false;
    let now = Date.now();
    const h = harness([{ tools: [{ name: 'slow', input: {} }] }, { text: 'ok' }], {
      tools: [slowTool('slow', release.promise)],
      browserWaiting: () => waiting,
      now: () => now,
    });
    await h.conversation.send('go');
    now += 10 * 60_000;
    // Their turn still runs long after they wrote.
    expect(h.conversation.userActive()).toBe(true);
    release.resolve();
    await h.conversation.idle();
    expect(h.conversation.userActive()).toBe(false);
    waiting = true;
    expect(h.conversation.userActive()).toBe(true);
    waiting = false;
    const host = started(h.conversation.startHost(request()));
    expect(h.conversation.userActive()).toBe(false);
    await host.done;
  });

  it('with since, leaves out what the user wrote until then, but not their turn or a later message', async () => {
    const release = deferred();
    let now = Date.now();
    const h = harness([{ tools: [{ name: 'slow', input: {} }] }, { text: 'ok' }, { text: 'ok' }], {
      tools: [slowTool('slow', release.promise)],
      now: () => now,
    });
    await h.conversation.send('remind me in a minute');
    // Their turn made a schedule a second later: it still runs, so they are talking here.
    const made = now + 1000;
    now += 5000;
    expect(h.conversation.userActive(made)).toBe(true);
    release.resolve();
    await h.conversation.idle();
    now += 55_000;
    expect(h.conversation.userActive()).toBe(true);
    expect(h.conversation.userActive(made)).toBe(false);
    await h.conversation.send('thanks');
    await h.conversation.idle();
    expect(h.conversation.userActive(made)).toBe(true);
  });
});

describe('startHost refuses', () => {
  it('without a model', () => {
    const h = harness([], { model: () => undefined });
    expect(h.conversation.startHost(request())).toEqual({ refused: 'noModel' });
  });

  it('once the conversation is closed', async () => {
    const h = harness([]);
    await h.conversation.close();
    expect(h.conversation.startHost(request())).toEqual({ refused: 'closed' });
  });

  it('while a turn runs, or the browser waits for the user here', async () => {
    const release = deferred();
    const h = harness([{ tools: [{ name: 'slow', input: {} }] }, { text: 'ok' }], {
      tools: [slowTool('slow', release.promise)],
    });
    await h.conversation.send('go');
    expect(h.conversation.startHost(request())).toEqual({ refused: 'busy' });
    release.resolve();
    await h.conversation.idle();
    h.conversation.browserWait({ reason: 'captcha', text: 'Solve the CAPTCHA' });
    expect(h.conversation.startHost(request())).toEqual({ refused: 'busy' });
    h.conversation.browserWait(undefined);
    expect('turnId' in h.conversation.startHost(request())).toBe(true);
    await h.conversation.idle();
  });
});
