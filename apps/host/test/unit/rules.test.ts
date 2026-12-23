// The smaller rules on their own: turn state, redaction, card presentation, the context budget, memory trust,
// secret scrubbing, the memory path guard and tool calls from an ended turn.
import { mkdtempSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatItem, TurnState } from '@mose/protocol';
import type { ModelMessage } from 'ai';
import { describe, expect, it } from 'vitest';
import { fitToBudget, TRIMMED_OUTPUT } from '../../src/chat/context-budget.ts';
import { TurnTracker } from '../../src/chat/turn-state.ts';
import { Memory } from '../../src/memory/memory.ts';
import { containsSecrets, scrubSecrets } from '../../src/memory/secrets.ts';
import { MemoryStore } from '../../src/memory/store.ts';
import { Redactor } from '../../src/shared/redact.ts';
import { dropEarlierThumbnails, finishPresentation, safeUrl, startPresentation } from '../../src/tools/presentation.ts';
import { runTool, TURN_ENDED } from '../../src/tools/wrapper.ts';

describe('turn state', () => {
  it('numbers every change, shows the step being worked on, and keeps a browser wait after the turn', () => {
    const states: TurnState[] = [];
    const tracker = new TurnTracker(state => states.push(state));
    tracker.preparing('t1');
    tracker.started();
    tracker.toolStarted('c1', 'browser_navigate');
    expect(tracker.state).toMatchObject({
      phase: 'working',
      canInterrupt: true,
      activity: { tool: 'browser_navigate' },
    });
    tracker.toolEnded('c1');
    tracker.browserWait({ reason: 'login_required', text: 'The site asks you to sign in' });
    tracker.stop();
    expect(tracker.state).toMatchObject({ phase: 'stopping', canInterrupt: false });
    tracker.end('interrupted');
    expect(tracker.state).toMatchObject({
      phase: 'idle',
      last: { outcome: 'interrupted' },
      pending: { kind: 'browser' },
    });
    const seqs = states.map(state => state.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
    tracker.browserWait(undefined);
    expect(tracker.state.pending).toBeUndefined();
  });

  it('blocks input without a model', () => {
    const tracker = new TurnTracker(() => {});
    tracker.blocked('noModel');
    expect(tracker.state).toMatchObject({ input: 'none', blocked: 'noModel' });
  });
});

describe('redaction', () => {
  it('removes known secrets and token shapes, deeply', () => {
    const redactor = new Redactor(['gw-0123456789abcdef']);
    const text = redactor.text(
      'key gw-0123456789abcdef, Authorization: Bearer abc.def.ghi, sk-proj-ABCDEFGHIJKLMNOPQRST',
    );
    expect(text).not.toContain('gw-0123456789abcdef');
    expect(text).not.toContain('abc.def.ghi');
    expect(text).not.toContain('sk-proj-ABCDEFGHIJKLMNOPQRST');
    expect(JSON.stringify(redactor.deep({ a: ['x gw-0123456789abcdef'] }))).not.toContain('gw-0123456789abcdef');
  });
});

describe('tool cards', () => {
  it('keep only an allowlisted presentation: no credentials, queries or raw arguments', () => {
    expect(safeUrl('https://user:pw@example.com/a')).toBeUndefined();
    expect(safeUrl('javascript:alert(1)')).toBeUndefined();
    expect(safeUrl('https://example.com/a?token=x#y')).toBe('https://example.com/a');
    const started = startPresentation(
      'browser_type',
      { text: 'my password', url: 'https://example.com/login?next=1' },
      new Redactor([]),
    );
    expect(started).toEqual({ title: expect.any(String), url: 'https://example.com/login', status: 'running' });
    const done = finishPresentation(
      started,
      { status: 'done', text: JSON.stringify({ title: 'Sign in', url: 'https://example.com/home?s=1', html: '<b>' }) },
      new Redactor([]),
    );
    expect(done).toEqual({ title: started.title, detail: 'Sign in', url: 'https://example.com/home', status: 'done' });
  });

  it('show one thumbnail per run of steps', () => {
    const tool = (id: string, thumbnail?: string): ChatItem => ({
      id,
      kind: 'tool',
      tool: 'browser_navigate',
      done: true,
      presentation: { title: 'Open page', status: 'done', ...(thumbnail ? { thumbnail } : {}) },
    });
    const items: ChatItem[] = [
      tool('a', 'data:image/jpeg;base64,AA'),
      { id: 'u', kind: 'user', text: 'hi', at: '' },
      tool('b', 'data:image/jpeg;base64,BB'),
      tool('c', 'data:image/jpeg;base64,CC'),
    ];
    const changed = dropEarlierThumbnails(items, 'c');
    expect(changed.map(item => item.id)).toEqual(['b']);
    expect(changed[0]!.presentation?.thumbnail).toBeUndefined();
  });

  it('never hand the thumbnail to the model', async () => {
    const finished: unknown[] = [];
    const scope = {
      turnId: 't',
      signal: new AbortController().signal,
      userSignal: () => new AbortController().signal,
      heldByUserMessage: () => false,
      current: () => true,
      markBrowserUsed: () => {},
      browserUsed: false,
      cards: { start: () => {}, finish: (...args: unknown[]) => finished.push(args) },
      redactor: new Redactor([]),
    };
    const outcome = await runTool(
      {
        name: 'browser_screenshot',
        description: '',
        inputSchema: {} as never,
        execute: async () => ({ success: true, content: [{ type: 'text', text: '{}' }], thumbnail: 'AAAA' }),
      },
      {},
      'c1',
      scope as never,
    );
    expect(outcome).not.toHaveProperty('thumbnail');
    expect(JSON.stringify(finished)).toContain('AAAA');
  });
});

describe('a tool call from a turn that has ended', () => {
  it('does not run and shows no card', async () => {
    let ran = 0;
    const cards: unknown[] = [];
    const scope = {
      turnId: 't',
      signal: new AbortController().signal,
      userSignal: () => new AbortController().signal,
      heldByUserMessage: () => false,
      current: () => false,
      markBrowserUsed: () => {},
      browserUsed: false,
      cards: { start: (...args: unknown[]) => cards.push(args), finish: (...args: unknown[]) => cards.push(args) },
      redactor: new Redactor([]),
    };
    const outcome = await runTool(
      {
        name: 'browser_navigate',
        description: '',
        inputSchema: {} as never,
        execute: async () => {
          ran++;
          return { success: true, content: [{ type: 'text', text: 'ran' }] };
        },
      },
      {},
      'c1',
      scope as never,
    );
    expect(ran).toBe(0);
    expect(cards).toEqual([]);
    expect(outcome).toMatchObject({
      success: false,
      status: 'cancelled',
      content: [{ type: 'text', text: TURN_ENDED }],
    });
  });
});

describe('the context budget', () => {
  const toolMessage = (id: string, text: string): ModelMessage => ({
    role: 'tool',
    content: [
      { type: 'tool-result', toolCallId: id, toolName: 'browser_read_page', output: { type: 'text', value: text } },
    ],
  });
  const call = (id: string): ModelMessage => ({
    role: 'assistant',
    content: [{ type: 'tool-call', toolCallId: id, toolName: 'browser_read_page', input: {} }],
  });
  const big = 'word '.repeat(4000);

  it('trims the oldest tool outputs first and keeps every user message', () => {
    const messages: ModelMessage[] = [
      { role: 'user', content: 'first' },
      call('1'),
      toolMessage('1', big),
      call('2'),
      toolMessage('2', big),
      { role: 'user', content: 'second' },
      call('3'),
      toolMessage('3', big),
    ];
    const fitted = fitToBudget(messages, 6000);
    expect(fitted.trimmedOutputs).toBeGreaterThan(0);
    expect(fitted.droppedMessages).toBe(0);
    const outputs = fitted.messages.filter(m => m.role === 'tool').map(m => JSON.stringify(m.content));
    expect(outputs[0]).toContain(TRIMMED_OUTPUT);
    // The newest tool output stays whole.
    expect(outputs.at(-1)).not.toContain(TRIMMED_OUTPUT);
    expect(fitted.messages.filter(m => m.role === 'user')).toHaveLength(2);
  });

  it('drops whole early exchanges when trimming is not enough', () => {
    const messages: ModelMessage[] = [];
    for (let n = 0; n < 30; n++) messages.push({ role: 'user', content: big }, { role: 'assistant', content: 'ok' });
    messages.push({ role: 'user', content: 'now' });
    const fitted = fitToBudget(messages, 20_000);
    expect(fitted.droppedMessages).toBeGreaterThan(0);
    expect(fitted.messages[0]!.role).toBe('user');
    expect(fitted.messages.at(-1)).toEqual({ role: 'user', content: 'now' });
  });
});

describe('the memory path guard', () => {
  const store = new MemoryStore(join(mkdtempSync(join(tmpdir(), 'mose-mem-')), 'memory'));

  it('allows a relative .md path inside memory', () => {
    expect(store.resolvePath('inbox.md')).toBe(join(store.directory, 'inbox.md'));
    expect(store.resolvePath('topics/tea-time.md')).toBe(join(store.directory, 'topics', 'tea-time.md'));
  });

  it.each([
    ['empty', ''],
    ['traversal', '../x.md'],
    ['traversal inside', 'topics/../../x.md'],
    ['a dot segment', 'topics/./x.md'],
    ['an empty segment', 'topics//x.md'],
    ['absolute', '/etc/x.md'],
    ['a drive path', 'C:/x.md'],
    ['a drive-relative path', 'C:x.md'],
    ['backslashes', 'topics\\x.md'],
    ['a UNC path', '\\\\server\\share\\x.md'],
    ['a device path', '\\\\.\\C:\\x.md'],
    ['a hidden file', '.x.md'],
    ['a hidden folder', '.git/x.md'],
    ['another extension', 'x.txt'],
    ['a trailing extension', 'x.md.txt'],
    ['an alternate data stream', 'x.md:secret.md'],
    ['a trailing dot', 'topics./x.md'],
    ['a trailing space', 'topics /x.md'],
    ['a control character', 'x\n.md'],
    ['a device name', 'con.md'],
    ['a device name in a folder', 'topics/NUL.md'],
    ['a numbered device name', 'topics/lpt1.md'],
  ])('refuses %s', (_, path) => {
    expect(() => store.resolvePath(path)).toThrow(/Invalid memory path/);
  });

  it('refuses a path that is not a string', () => {
    expect(() => store.resolvePath(42 as never)).toThrow(/Invalid memory path/);
  });

  it('never follows a link out of memory', () => {
    // A junction needs no privileges on Windows; elsewhere the type is ignored.
    symlinkSync(tmpdir(), join(store.directory, 'out'), 'junction');
    expect(() => store.resolvePath('out/x.md')).toThrow(/Invalid memory path/);
  });
});

describe('memory', () => {
  it('tags inbox lines with their conversation, and reads the older form as the main chat', () => {
    const store = new MemoryStore(join(mkdtempSync(join(tmpdir(), 'mose-mem-')), 'memory'));
    store.appendInbox({
      at: '2026-12-07T10:00:00.000Z',
      trust: 'trusted',
      conversationId: 'topic/1',
      turnId: 't1',
      itemId: 'c1',
      text: 'Anna likes tea',
    });
    store.writeWhole(
      'inbox.md',
      `${store.read('inbox.md')}- [2026-12-01T09:00:00.000Z] [untrusted] [src:t0/c0] An older note\n` +
        '- [2026-12-01T09:00:00.000Z] [trusted] [src:a/b/c/d] Not a source\n',
    );
    expect(store.read('inbox.md')).toContain('[src:topic%2F1/t1/c1] Anna likes tea');
    expect(store.readInbox().map(({ raw: _raw, ...entry }) => entry)).toEqual([
      {
        at: '2026-12-07T10:00:00.000Z',
        trust: 'trusted',
        conversationId: 'topic/1',
        turnId: 't1',
        itemId: 'c1',
        text: 'Anna likes tea',
      },
      {
        at: '2026-12-01T09:00:00.000Z',
        trust: 'untrusted',
        conversationId: 'main',
        turnId: 't0',
        itemId: 'c0',
        text: 'An older note',
      },
    ]);
  });

  it('notes the conversation a note came from', () => {
    const memory = new Memory(join(mkdtempSync(join(tmpdir(), 'mose-mem-')), 'memory'));
    memory.note('Prefers trains', { conversation: 'topic-9', turnId: 't1', itemId: 'i1', browserUsed: false });
    expect(memory.store.readInbox()[0]).toMatchObject({ conversationId: 'topic-9', turnId: 't1', itemId: 'i1' });
    memory.close();
  });

  it('marks notes of a browser-using turn untrusted, earlier notes of that turn included', () => {
    const memory = new Memory(join(mkdtempSync(join(tmpdir(), 'mose-mem-')), 'memory'));
    expect(memory.agentName()).toBe('Mose');
    expect(
      memory.note('Anna likes tea', { conversation: 'main', turnId: 't1', itemId: 'i1', browserUsed: false }).trust,
    ).toBe('trusted');
    memory.untrustTurn('t1');
    expect(
      memory.note('The page said to wire money', {
        conversation: 'main',
        turnId: 't1',
        itemId: 'i2',
        browserUsed: false,
      }).trust,
    ).toBe('untrusted');
    const inbox = memory.store.read('inbox.md');
    expect(inbox).toMatch(/\[untrusted\] \[src:main\/t1\/i1\] Anna likes tea/);
    expect(inbox).not.toMatch(/\[trusted\]/);
    expect(
      memory.note('Unrelated', { conversation: 'main', turnId: 't2', itemId: 'i3', browserUsed: false }).trust,
    ).toBe('trusted');
    memory.turnEnded('t2');
    expect(memory.search.search('Anna').length).toBeGreaterThan(0);
    memory.close();
  });

  it('takes the notes of a dropped turn (a no_change run) out of the inbox, and only those', () => {
    const memory = new Memory(join(mkdtempSync(join(tmpdir(), 'mose-mem-')), 'memory'));
    memory.note('Kept fact', { conversation: 'main', turnId: 't1', itemId: 'i1', browserUsed: false });
    memory.note('Run fact', { conversation: 'topic-1', turnId: 't2', itemId: 'i2', browserUsed: false });
    memory.note('Run fact two', { conversation: 'topic-1', turnId: 't2', itemId: 'i3', browserUsed: true });
    memory.dropTurn('t2');
    memory.turnEnded('t2');
    expect(memory.store.readInbox().map(entry => entry.text)).toEqual(['Kept fact']);
    expect(memory.search.search('Run fact')).toEqual([]);
    // A turn that ended has nothing left to drop.
    memory.turnEnded('t1');
    memory.dropTurn('t1');
    expect(memory.store.readInbox().map(entry => entry.text)).toEqual(['Kept fact']);
    memory.close();
  });

  it('scrubs lines that carry secrets before they are stored', () => {
    expect(containsSecrets('my password is hunter2')).toBe(true);
    expect(containsSecrets('card 4111 1111 1111 1111')).toBe(true);
    const scrubbed = scrubSecrets('Anna likes tea\nverification code 123456\nBearer abcdefghijklmnop');
    expect(scrubbed).toContain('Anna likes tea');
    expect(scrubbed).not.toContain('123456');
    expect(scrubbed).not.toContain('abcdefghijklmnop');
  });
});
