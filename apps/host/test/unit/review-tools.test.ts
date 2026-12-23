// preferences_update without a model: refused in a turn the host started (also once the user wrote into it), without
// the user's own words, after the
// browser was used, and for a preferences file whose When cannot be read; otherwise the whole file is written once.
// reviewFiles writes through memory (secrets scrubbed) with one git commit (git is slow on Windows: longer timeouts).
import { afterEach, describe, expect, it } from 'vitest';
import type { Memory } from '../../src/memory/memory.ts';
import { HEARTBEAT_TEMPLATE } from '../../src/review/heartbeat.ts';
import { PROACTIVE_TEMPLATE } from '../../src/review/preferences.ts';
import { type ReviewFile, reviewFiles, reviewTools } from '../../src/review/tools.ts';
import { Redactor } from '../../src/shared/redact.ts';
import { type HostTool, ToolError, type TurnScope } from '../../src/tools/host-tool.ts';
import { TOOLS } from '../../src/tools/registry.ts';
import { hasGit, memoryFixture } from './helpers/memory-fixture.ts';

const ASK = 'Please change my quiet hours so you only reach out from 8 to 22.';
const PREFS = `# PROACTIVE_PREFERENCES\n\n## When\n- 08:00–22:00\n- Sunday off\n`;

function scope(o: { startedBy?: 'user' | 'host'; texts?: string[]; browserUsed?: boolean } = {}): TurnScope {
  return {
    conversation: 'main',
    turnId: 't1',
    startedBy: o.startedBy ?? 'user',
    userTexts: () => (o.startedBy === 'host' ? [] : (o.texts ?? [ASK])),
    signal: new AbortController().signal,
    userSignal: () => new AbortController().signal,
    heldByUserMessage: () => false,
    current: () => true,
    markBrowserUsed: () => {},
    browserUsed: o.browserUsed ?? false,
    cards: { start: () => {}, finish: () => {} },
    redactor: new Redactor([]),
  };
}

function setup() {
  const files: Record<ReviewFile, string> = {
    'PROACTIVE_PREFERENCES.md': PROACTIVE_TEMPLATE,
    'HEARTBEAT.md': HEARTBEAT_TEMPLATE,
  };
  const writes: [ReviewFile, string][] = [];
  const [tool] = reviewTools({
    read: file => files[file],
    write: (file, content) => {
      writes.push([file, content]);
      files[file] = content;
    },
  }) as [HostTool];
  const call = async (input: unknown, turn = scope()) => {
    const outcome = await tool.execute(input, { callId: 'c1', scope: turn });
    return JSON.parse(outcome.content.map(part => (part.type === 'text' ? part.text : '')).join(''));
  };
  return { tool, files, writes, call };
}

describe('preferences_update', () => {
  it('has a registry row', () => {
    const { tool } = setup();
    expect(tool.name).toBe('preferences_update');
    expect(TOOLS[tool.name]).toEqual({ title: 'Update preferences', activity: 'Updating preferences…' });
  });

  it('writes the file when the user asked in their own words, and says what it now reads', async () => {
    const { call, files, writes } = setup();
    const result = await call({
      file: 'PROACTIVE_PREFERENCES.md',
      content: PREFS,
      userRequest: 'only reach out from 8 to 22',
    });
    expect(result).toEqual({
      updated: true,
      file: 'PROACTIVE_PREFERENCES.md',
      windows: ['08:00–22:00'],
      offDays: [7],
    });
    expect(files['PROACTIVE_PREFERENCES.md']).toBe(PREFS);
    expect(writes).toHaveLength(1);
    const checklist = await call({
      file: 'HEARTBEAT.md',
      content: '# HEARTBEAT\n- Check the blog',
      userRequest: ASK,
    });
    expect(checklist).toEqual({ updated: true, file: 'HEARTBEAT.md', items: ['Check the blog'] });
    expect(files['HEARTBEAT.md']).toBe('# HEARTBEAT\n- Check the blog\n');
    // The same content again changes nothing.
    expect(await call({ file: 'HEARTBEAT.md', content: '# HEARTBEAT\n- Check the blog\n', userRequest: ASK })).toEqual({
      updated: false,
      reason: 'unchanged',
      file: 'HEARTBEAT.md',
    });
    expect(writes).toHaveLength(2);
  });

  it('is refused in a turn the host started (the review), whatever it quotes', async () => {
    const { call, writes } = setup();
    const input = { file: 'HEARTBEAT.md', content: '- x', userRequest: ASK };
    await expect(call(input, scope({ startedBy: 'host', texts: [ASK] }))).rejects.toThrow(/did not start this turn/);
    expect(writes).toEqual([]);
  });

  it('is refused in a review or scheduled run the user wrote into, even when the reply quotes them whole', async () => {
    const { call, writes } = setup();
    const input = { file: 'HEARTBEAT.md', content: '- x', userRequest: 'ok' };
    for (const startedAs of [{ kind: 'review' as const }, { kind: 'schedule' as const, scheduleId: 's', runId: 'r' }])
      await expect(call(input, { ...scope({ texts: ['ok'] }), startedAs })).rejects.toThrow(
        /started by the host.*say it again in a new message/,
      );
    expect(writes).toEqual([]);
  });

  it("is refused unless userRequest quotes the user's message in this turn", async () => {
    const { call, writes } = setup();
    for (const userRequest of ['change my quiet hours to midnight', 'only', ''])
      await expect(call({ file: 'PROACTIVE_PREFERENCES.md', content: PREFS, userRequest })).rejects.toThrow(
        userRequest ? /quote the user's own message/ : /./,
      );
    expect(writes).toEqual([]);
  });

  it('is refused after the browser was used in the turn', async () => {
    const { call, writes } = setup();
    await expect(
      call({ file: 'HEARTBEAT.md', content: '- x', userRequest: ASK }, scope({ browserUsed: true })),
    ).rejects.toThrow(/browser was used/);
    expect(writes).toEqual([]);
  });

  it('refuses a preferences file whose When section cannot be read, before writing', async () => {
    const { call, writes, files } = setup();
    for (const content of [
      '# P\n## Tell me about\n- prices\n',
      '## When\n- whenever you like\n',
      '## When\n- 25:00-26:00\n',
      '## When\n- 8:00-22:00\n- around 9:3\n',
    ])
      await expect(call({ file: 'PROACTIVE_PREFERENCES.md', content, userRequest: ASK })).rejects.toThrow(ToolError);
    expect(writes).toEqual([]);
    expect(files['PROACTIVE_PREFERENCES.md']).toBe(PROACTIVE_TEMPLATE);
  });
});

const open: Memory[] = [];
afterEach(async () => {
  for (const memory of open.splice(0)) {
    await memory.git.flush();
    memory.close();
  }
}, 30_000);

describe('reviewFiles', () => {
  it('memory starts with both templates', () => {
    const { memory } = memoryFixture();
    open.push(memory);
    expect(memory.store.read('PROACTIVE_PREFERENCES.md')).toBe(PROACTIVE_TEMPLATE);
    expect(memory.store.read('HEARTBEAT.md')).toBe(HEARTBEAT_TEMPLATE);
  }, 30_000);

  it.skipIf(!hasGit)(
    'writes through memory with one commit',
    async () => {
      const { memory } = memoryFixture();
      open.push(memory);
      await memory.git.flush();
      const before = (await memory.git.log(50)).length;
      const files = reviewFiles(memory);
      files.write('HEARTBEAT.md', '# HEARTBEAT\n- Check the blog\n');
      expect(files.read('HEARTBEAT.md')).toBe('# HEARTBEAT\n- Check the blog\n');
      const log = await memory.git.log(50);
      expect(log.length - before).toBe(1);
      expect(log[0]!.message).toBe('User updated HEARTBEAT.md');
      expect(memory.search.search('blog').length).toBeGreaterThan(0);
    },
    30_000,
  );
});
