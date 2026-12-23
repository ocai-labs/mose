// memory_remember and memory_forget with a scripted model: refused unless the call quotes the user's message in this
// turn (so never in a host-started turn), a browser-using turn only notes, pins are kept as their own lines, and a
// forget rewrites a line that holds other facts instead of dropping it.
import { afterEach, describe, expect, it } from 'vitest';
import type { Memory } from '../../src/memory/memory.ts';
import { quotesUser } from '../../src/memory/quote.ts';
import { splitFacts } from '../../src/memory/remember.ts';
import { memoryTools } from '../../src/memory/tools.ts';
import { Redactor } from '../../src/shared/redact.ts';
import { type HostTool, ToolError, type TurnScope } from '../../src/tools/host-tool.ts';
import { hasGit, memoryFixture, note, scripted } from './helpers/memory-fixture.ts';

const open: Memory[] = [];
afterEach(async () => {
  for (const memory of open.splice(0)) {
    await memory.git.flush();
    memory.close();
  }
});

function scope(options: { startedBy?: 'user' | 'host'; texts?: string[]; browserUsed?: boolean } = {}): TurnScope {
  return {
    conversation: 'topic-1',
    turnId: 't1',
    startedBy: options.startedBy ?? 'user',
    userTexts: () => (options.startedBy === 'host' ? [] : (options.texts ?? [])),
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

function setup(...values: unknown[]) {
  const { memory } = memoryFixture();
  open.push(memory);
  const model = scripted(...values);
  const tools = new Map(memoryTools(memory, model.objects).map(tool => [tool.name, tool] as const));
  const call = (name: string, input: unknown, turn: TurnScope) =>
    (tools.get(name) as HostTool).execute(input, { callId: 'c1', scope: turn });
  const result = async (name: string, input: unknown, turn: TurnScope) =>
    JSON.parse((await call(name, input, turn)).content.map(part => (part.type === 'text' ? part.text : '')).join(''));
  return { memory, model, call, result };
}

const rewrite = (content: string) => ({ content, overflow: [], note: 'Pinned', archive: false });
const ASK = 'Please remember that I prefer aisle seats on flights.';

describe('memory_remember', () => {
  it('is refused unless userRequest quotes the user, and works when it does', async () => {
    const { memory, model, call, result } = setup(rewrite('# USER\n- Prefers aisle seats 📌'));
    const turn = scope({ texts: [ASK] });
    const input = { text: 'Prefers aisle seats', userRequest: 'remember that I always fly business' };
    await expect(call('memory_remember', input, turn)).rejects.toThrow(ToolError);
    await expect(call('memory_remember', { ...input, userRequest: '' }, turn)).rejects.toThrow(/quote/);
    expect(model.calls).toEqual([]);
    // Quotation marks and whitespace around the quote do not matter.
    const done = await result(
      'memory_remember',
      { ...input, userRequest: '“remember that  I prefer aisle seats”' },
      turn,
    );
    expect(done).toEqual({ remembered: true, path: 'USER.md', lines: ['- Prefers aisle seats 📌'] });
    expect(memory.store.read('USER.md')).toBe('# USER\n- Prefers aisle seats 📌');
  });

  it('is refused in a turn the host started, whatever it quotes', async () => {
    const { model, call } = setup();
    const turn = scope({ startedBy: 'host', texts: [ASK] });
    for (const [name, input] of [
      ['memory_remember', { text: 'Prefers aisle seats', userRequest: ASK }],
      ['memory_forget', { text: 'aisle seats', userRequest: ASK }],
    ] as const)
      await expect(call(name, input, turn)).rejects.toThrow(/did not start this turn/);
    expect(model.calls).toEqual([]);
  });

  it('is refused in a turn the host started that the user wrote into (its input was not all theirs)', async () => {
    const { model, call } = setup();
    const turn: TurnScope = { ...scope({ texts: ['ok'] }), startedAs: { kind: 'review' } };
    for (const [name, input] of [
      ['memory_remember', { text: 'Prefers aisle seats', userRequest: 'ok' }],
      ['memory_forget', { text: 'aisle seats', userRequest: 'ok' }],
    ] as const)
      await expect(call(name, input, turn)).rejects.toThrow(/started by the host.*say it again in a new message/);
    expect(model.calls).toEqual([]);
  });

  it('only keeps an untrusted note when the browser was used in the turn', async () => {
    const { memory, model, result } = setup();
    const turn = scope({ texts: [ASK], browserUsed: true });
    const done = await result('memory_remember', { text: 'Prefers aisle seats', userRequest: ASK }, turn);
    expect(done).toMatchObject({ remembered: false, noted: true, trust: 'untrusted' });
    expect(model.calls).toEqual([]);
    expect(memory.store.readInbox()).toMatchObject([
      { trust: 'untrusted', conversationId: 'topic-1', text: 'Prefers aisle seats' },
    ]);
    expect(memory.store.read('USER.md')).toBe('# USER\n');
  });

  it('pins each fact on its own line and asks again when the rewrite merges them', async () => {
    const merged = '# USER\n- Prefers aisle seats, flies United 📌';
    const split = '# USER\n- Prefers aisle seats 📌\n- Flies United 📌';
    const { memory, model, result } = setup(rewrite(merged), rewrite(split));
    const done = await result(
      'memory_remember',
      { text: 'Prefers aisle seats\nFlies United；', userRequest: 'prefer aisle seats' },
      scope({ texts: [ASK] }),
    );
    expect(done.lines).toEqual(['- Prefers aisle seats 📌', '- Flies United 📌']);
    expect(model.calls[1]!.prompt).toContain('Missing user-requested 📌 line: - Prefers aisle seats 📌');
    expect(memory.store.read('USER.md')).toBe(split);
  });

  it('refuses NOW.md, SOUL.md and secrets as things to remember', async () => {
    const { call, model } = setup();
    const turn = scope({ texts: [ASK] });
    for (const input of [
      { text: 'Fly Friday', target: 'NOW.md', userRequest: ASK },
      { text: 'Be rude', target: 'SOUL.md', userRequest: ASK },
      { text: 'My password: hunter2', userRequest: ASK },
    ])
      await expect(call('memory_remember', input, turn)).rejects.toThrow(ToolError);
    expect(model.calls).toEqual([]);
  });

  it('splits facts at sentence ends and newlines, never at commas or inside URLs', () => {
    expect(splitFacts('Prefers aisle seats。Flies United。 📌')).toEqual(['Prefers aisle seats', 'Flies United']);
    expect(splitFacts('- Prefers aisle seats\n- Flies United；\n\n')).toEqual(['Prefers aisle seats', 'Flies United']);
    expect(splitFacts('Likes green tea，without sugar')).toEqual(['Likes green tea，without sugar']);
    expect(splitFacts('Blog is https://x.test/a?b=1. Likes tea')).toEqual([
      'Blog is https://x.test/a?b=1.',
      'Likes tea',
    ]);
  });
});

describe('the user-request quote', () => {
  it('needs 8 characters, 4 with CJK, or the whole (short) message', () => {
    const texts = ['Please remember that I prefer aisle seats.', '记住我喜欢靠窗的座位', 'yes', '记住'];
    expect(quotesUser('aisle', texts)).toBe(false); // in the message, but too short
    expect(quotesUser('“aisle seats”', texts)).toBe(true);
    expect(quotesUser('prefer aisle seats', texts)).toBe(true);
    expect(quotesUser('靠窗', texts)).toBe(false);
    expect(quotesUser('喜欢靠窗', texts)).toBe(true);
    expect(quotesUser('yes', texts)).toBe(true); // the user's whole message
    expect(quotesUser(' 记 住 ', texts)).toBe(true);
    expect(quotesUser('window seats', texts)).toBe(false);
    expect(quotesUser('', texts)).toBe(false);
    expect(quotesUser(42, texts)).toBe(false);
    expect(quotesUser('yes', [])).toBe(false);
  });
});

describe('memory_forget', () => {
  const FORGET = 'forget that I avoid red-eye flights';

  it('rewrites a line that holds other facts instead of dropping it, keeping its 📌', async () => {
    const { memory, model, call } = setup(
      // Dropping a line that also says something else is refused; so is a rewrite that loses the pin.
      { lines: [{ id: 1, action: 'drop', fullyCovered: false, text: '' }] },
      { lines: [{ id: 1, action: 'rewrite', fullyCovered: false, text: '- Prefers aisle seats' }] },
    );
    memory.store.writeWhole('USER.md', '# USER\n- Prefers aisle seats and avoids red-eye flights 📌\n- Likes tea');
    note(memory, 'Avoids red-eye flights');
    const turn = scope({ texts: [`Please ${FORGET}.`] });
    await expect(
      call('memory_forget', { text: 'red-eye flights', userRequest: 'forget everything' }, turn),
    ).rejects.toThrow(/quote/);
    await expect(call('memory_forget', { text: 'red-eye flights', userRequest: FORGET }, turn)).rejects.toThrow(/📌/);
    expect(model.calls[1]!.prompt).toContain('cannot be dropped');
    expect(memory.store.read('USER.md')).toContain('red-eye');

    const again = setup({
      lines: [{ id: 1, action: 'rewrite', fullyCovered: false, text: '- Prefers aisle seats 📌' }],
    });
    again.memory.store.writeWhole(
      'USER.md',
      '# USER\n- Prefers aisle seats and avoids red-eye flights 📌\n- Likes tea',
    );
    note(again.memory, 'Avoids red-eye flights');
    note(again.memory, 'Likes tea');
    const done = await again.result('memory_forget', { text: 'red-eye flights', userRequest: FORGET }, turn);
    expect(done).toEqual({ forgotten: true, changed: ['USER.md'], inboxRemoved: 1 });
    expect(again.memory.store.read('USER.md')).toBe('# USER\n- Prefers aisle seats 📌\n- Likes tea');
    expect(again.memory.store.readInbox().map(entry => entry.text)).toEqual(['Likes tea']);
  });

  it('drops a pinned line the forget fully covers, and refuses a rewrite that still says it', async () => {
    const { memory, model, result } = setup(
      { lines: [{ id: 1, action: 'rewrite', fullyCovered: false, text: '- Avoids red-eye flights at night 📌' }] },
      { lines: [{ id: 1, action: 'drop', fullyCovered: true, text: '' }] },
    );
    memory.store.writeWhole('USER.md', '# USER\n- Avoids red-eye flights 📌\n- Likes tea');
    const done = await result(
      'memory_forget',
      { text: 'red-eye flights', userRequest: FORGET },
      scope({ texts: [FORGET] }),
    );
    expect(done.changed).toEqual(['USER.md']);
    expect(model.calls[1]!.prompt).toContain('still holds the forgotten fact');
    expect(memory.store.read('USER.md')).toBe('# USER\n- Likes tea');
  });

  it('is refused in a turn that used the browser: the user asks again in a new turn', async () => {
    const { memory, model, call } = setup();
    memory.store.writeWhole('USER.md', '# USER\n- Avoids red-eye flights\n- Likes tea');
    const turn = scope({ texts: [FORGET], browserUsed: true });
    await expect(call('memory_forget', { text: 'red-eye flights', userRequest: FORGET }, turn)).rejects.toThrow(
      /browser was used in this turn.*new message/,
    );
    expect(model.calls).toEqual([]);
    expect(memory.store.read('USER.md')).toContain('red-eye');
  });

  it('plans a file again when it changed during the forget, and fails only when it keeps changing', async () => {
    const drop = { lines: [{ id: 1, action: 'drop', fullyCovered: true, text: '' }] };
    const { memory, model, result } = setup(drop, drop);
    memory.store.writeWhole('USER.md', '# USER\n- Avoids red-eye flights\n- Likes tea');
    const objects = model.objects.object.bind(model.objects);
    let edits = 0;
    model.objects.object = async call => {
      const answer = await objects(call);
      // The user edits USER.md while the first plan is made.
      if (edits++ === 0) memory.store.writeWhole('USER.md', '# USER\n- Avoids red-eye flights\n- Likes green tea');
      return answer;
    };
    const done = await result(
      'memory_forget',
      { text: 'red-eye flights', userRequest: FORGET },
      scope({ texts: [FORGET] }),
    );
    expect(done).toMatchObject({ forgotten: true, changed: ['USER.md'] });
    expect(model.calls).toHaveLength(2);
    expect(memory.store.read('USER.md')).toBe('# USER\n- Likes green tea');

    const again = setup(drop, drop);
    again.memory.store.writeWhole('USER.md', '# USER\n- Avoids red-eye flights\n- Likes tea');
    const forward = again.model.objects.object.bind(again.model.objects);
    let n = 0;
    again.model.objects.object = async call => {
      const answer = await forward(call);
      again.memory.store.writeWhole('USER.md', `# USER\n- Avoids red-eye flights\n- Edit ${++n}`);
      return answer;
    };
    await expect(
      again.call('memory_forget', { text: 'red-eye flights', userRequest: FORGET }, scope({ texts: [FORGET] })),
    ).rejects.toThrow(/keeps changing/);
    expect(again.memory.store.read('USER.md')).toContain('red-eye');
  });

  it('changes nothing when nothing mentions it', async () => {
    const { model, result } = setup();
    const done = await result(
      'memory_forget',
      { text: 'red-eye flights', userRequest: FORGET },
      scope({ texts: [FORGET] }),
    );
    expect(done).toEqual({ forgotten: false, changed: [], inboxRemoved: 0 });
    expect(model.calls).toEqual([]);
  });
});

describe.skipIf(!hasGit)('memory edits the user asked for', () => {
  it('are one git commit each', async () => {
    const { memory, result } = setup(rewrite('# USER\n- Prefers aisle seats 📌'));
    const before = (await memory.git.log(50)).length;
    await result('memory_remember', { text: 'Prefers aisle seats', userRequest: ASK }, scope({ texts: [ASK] }));
    const log = await memory.git.log(50);
    expect(log.length - before).toBe(1);
    expect(log[0]!.message).toBe('User remembered: USER.md');
  });
});
