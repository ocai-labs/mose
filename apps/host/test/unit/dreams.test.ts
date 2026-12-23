// The nightly reflection (memory/dreams.ts): the closed day's window, the counts the host makes, the dream file, the
// synthesis that follows it (within its budget, resident in the prompt), and the days it leaves alone.
import { afterEach, describe, expect, it } from 'vitest';
import { TranscriptStore } from '../../src/chat/transcript.ts';
import type { UserMessage } from '../../src/chat/user-messages.ts';
import {
  computeMetrics,
  dayWindow,
  dream,
  renderSynthesis,
  SYNTHESIS_FILE,
  windowEntries,
} from '../../src/memory/dreams.ts';
import { AgentIdentity } from '../../src/memory/identity.ts';
import type { Memory } from '../../src/memory/memory.ts';
import { budgetFor } from '../../src/memory/store.ts';
import { estimateTokens } from '../../src/shared/tokens.ts';
import { memoryFixture, scripted } from './helpers/memory-fixture.ts';

const tz = 'Asia/Shanghai';
// 2026-12-11 09:00 in Shanghai: the closed maintenance day is 2026-12-10 (04:00 Dec 10 to 04:00 Dec 11).
const now = new Date('2026-12-11T01:00:00Z');
const open: Memory[] = [];
afterEach(async () => {
  for (const memory of open.splice(0)) {
    await memory.git.flush();
    memory.close();
  }
});
function fixture() {
  const f = memoryFixture();
  open.push(f.memory);
  return f;
}

const message = (id: string, at: string, text = 'hello'): UserMessage => ({ id, conversation: 'main', at, text });
const DAY_MESSAGES = [
  message('u1', '2026-12-10T01:00:00Z', 'Find flights to Wuhan'),
  message('u2', '2026-12-10T05:00:00Z', 'No, give me the price with tax'),
  message('u3', '2026-12-10T19:30:00Z', 'Thanks'),
];
const DREAM = {
  durable: 'I am fairly sure they want the full price first.',
  alive: 'The Wuhan trip on Dec 24 is open.',
  review: 'I quoted a price without tax and was corrected.',
  firstMove: 'Check the fare again before noon.',
};
const SYNTHESIS = {
  whoAndHow: 'They decide fast once the options are narrowed; answer in Chinese.',
  values: ['Aisle seats'],
  boundaries: ['Never pay without asking'],
  frictions: [{ text: 'Quoted prices without tax', since: '2026-12-10' }],
  unsure: ['Their budget for hotels'],
};
const JOURNAL_10 = `## 09:00–09:20 · Main chat

Looked for flights to Wuhan.

### Verified extraction

- [correction|high] Prices must include tax · quote: "give me the price with tax" · src: u2
- [fact|high] Flies to Wuhan · quote: "flights to Wuhan" · src: u1
`;
const JOURNAL_11 = `## 03:30–03:40 · Main chat

Late check on the fare.

## 08:00–08:10 · Main chat

Next morning, outside the window.
`;

function run(memory: Memory, objects: ReturnType<typeof scripted>['objects'], messages = DAY_MESSAGES) {
  const logs: string[] = [];
  const result = dream({ memory, objects, now, tz, log: line => logs.push(line), userMessages: () => messages });
  return result.then(outcome => ({ outcome, logs }));
}

describe('the dream window and counts', () => {
  it('runs 04:00 to 04:00 local and takes the journal entries that ended inside it', () => {
    const window = dayWindow('2026-12-10', tz);
    expect(new Date(window.start).toISOString()).toBe('2026-12-09T20:00:00.000Z');
    expect(new Date(window.end).toISOString()).toBe('2026-12-10T20:00:00.000Z');
    const journals: Record<string, string> = { '2026-12-10': JOURNAL_10, '2026-12-11': JOURNAL_11 };
    const entries = windowEntries(date => journals[date] ?? '', window, tz);
    expect(entries.map(entry => entry.split('\n')[0])).toEqual([
      '## 09:00–09:20 · Main chat',
      '## 03:30–03:40 · Main chat',
    ]);
  });

  it('counts the messages a verified correction cites, once each, and the open NOW rows', () => {
    const metrics = computeMetrics(
      dayWindow('2026-12-10', tz),
      DAY_MESSAGES,
      [
        JOURNAL_10,
        '- [procedural|low] Check first · quote: "x" · src: u2\n- [correction|low] Old · quote: "y" · src: u9',
      ],
      '# NOW\n- [ ] Book the hotel\n- [x] Renew the card\n- [ ] Call the bank\n',
      tz,
    );
    expect(metrics).toMatchObject({
      date: '2026-12-10',
      user_turns: 3,
      corrected_turns: 1,
      correction_free_rate: 0.67,
      open_commitments: 2,
    });
    expect(metrics.window_start).toBe('2026-12-10 04:00 UTC+08:00');
  });
});

describe('the nightly dream', () => {
  it('writes the closed day with the host’s counts, then a synthesis that goes into the prompt', async () => {
    const { memory } = fixture();
    memory.store.writeWhole('journal/2026-12-10.md', JOURNAL_10);
    const model = scripted(DREAM, SYNTHESIS);
    const { outcome } = await run(memory, model.objects);
    expect(outcome).toEqual({ dreamed: 'dreams/2026-12-10.md', synthesis: true });
    expect(model.calls.map(call => call.role)).toEqual(['background', 'background']);
    // The model sees the day's record, not the counts it must not write.
    expect(model.calls[0]!.prompt).toContain('give me the price with tax');
    expect(model.calls[0]!.prompt).toContain('Looked for flights to Wuhan');
    const text = memory.store.read('dreams/2026-12-10.md');
    expect(text).toMatch(/^---\ndate: 2026-12-10\n/u);
    expect(text).toContain('correction_free_rate: 0.67');
    expect(text).toContain('# Dream: 2026-12-10\n\nI am fairly sure');
    expect(text).toContain("**Tomorrow's first move:** Check the fare again before noon.");
    const synthesis = memory.store.read(SYNTHESIS_FILE);
    expect(synthesis).toContain('- Quoted prices without tax (since 2026-12-10)');
    expect(memory.core()).toContain(`## ${SYNTHESIS_FILE}\n\n# How to work with the user`);
    expect(memory.store.read('INDEX.md')).toContain('- dreams/ — 1 nightly reflections, latest 2026-12-10');
    expect(memory.search.search('price with tax').some(hit => hit.path === 'dreams/2026-12-10.md')).toBe(true);
  });

  it('reads yesterday’s first move, and shows the newest dream in the Identity tab', async () => {
    const { memory } = fixture();
    memory.store.writeWhole('dreams/2026-12-08.md', "# Dream\n\n**Tomorrow's first move:** Ask about the visa.\n");
    const model = scripted(DREAM, SYNTHESIS);
    await run(memory, model.objects);
    expect(model.calls[0]!.prompt).toContain('"yesterdaysFirstMove":"Ask about the visa."');
    const identity = new AgentIdentity(memory.store, { get: () => undefined, set: () => {} });
    expect(identity.identity().dream).toEqual({
      date: '2026-12-10',
      path: 'dreams/2026-12-10.md',
      userTurns: 3,
      correctionFreeRate: 1,
      firstMove: 'Check the fare again before noon.',
    });
  });

  it('leaves a day alone that has its dream already or had no messages, with no model call', async () => {
    const { memory } = fixture();
    const model = scripted();
    expect((await run(memory, model.objects, [])).outcome).toEqual({ skipped: 'quiet' });
    memory.store.writeWhole('dreams/2026-12-10.md', '# My own edit\n');
    expect((await run(memory, model.objects)).outcome).toEqual({ skipped: 'done' });
    expect(memory.store.read('dreams/2026-12-10.md')).toBe('# My own edit\n');
    expect(model.calls).toHaveLength(0);
  });

  it('writes nothing when the dream call fails, and keeps the dream when only the synthesis fails', async () => {
    const { memory } = fixture();
    const failing = await run(memory, scripted(new Error('down')).objects);
    expect(failing.outcome).toEqual({ skipped: 'failed' });
    expect(memory.store.read('dreams/2026-12-10.md')).toBe('');
    const half = await run(memory, scripted(DREAM, new Error('down')).objects);
    expect(half.outcome).toEqual({ dreamed: 'dreams/2026-12-10.md', synthesis: false });
    expect(memory.store.read(SYNTHESIS_FILE)).toBe('');
    expect(memory.core()).not.toContain(SYNTHESIS_FILE);
  });

  it('scrubs secrets the model repeats', async () => {
    const { memory } = fixture();
    await run(memory, scripted({ ...DREAM, alive: 'The password is hunter22, keep it.' }, SYNTHESIS).objects);
    const text = memory.store.read('dreams/2026-12-10.md');
    expect(text).not.toContain('hunter22');
  });
});

describe('the synthesis', () => {
  it('drops list items until it fits its budget, and dates a friction only with a real date', () => {
    const many = Array.from({ length: 80 }, (_, i) => `Item ${i} ${'detail '.repeat(20)}`);
    const text = renderSynthesis({
      ...SYNTHESIS,
      values: many,
      boundaries: many,
      frictions: [{ text: 'A friction', since: 'yesterday' }],
    });
    expect(estimateTokens(text)).toBeLessThanOrEqual(budgetFor(SYNTHESIS_FILE));
    expect(text).toContain('- A friction\n');
    expect(text).toContain("## What I'm still unsure about\n\n- Their budget for hotels");
  });
});

describe("the user's messages across conversations", () => {
  it('lists user items in the window, oldest first, from every conversation', () => {
    const store = new TranscriptStore(':memory:');
    const topic = store.createTopic('t-trip', 'Trip');
    const main = store.forConversation('main');
    main.upsertItem({ id: 'a', kind: 'user', text: 'early', at: '2026-12-09T19:00:00.000Z' });
    main.upsertItem({ id: 'b', kind: 'user', text: 'in', at: '2026-12-10T08:00:00.000Z' });
    main.upsertItem({ id: 'c', kind: 'agent', text: 'reply', done: true, at: '2026-12-10T08:01:00.000Z' });
    store
      .forConversation(topic.id)
      .upsertItem({ id: 'd', kind: 'user', text: 'topic', at: '2026-12-10T07:00:00.000Z' });
    const listed = store.userMessages('2026-12-09T20:00:00.000Z', '2026-12-10T20:00:00.000Z');
    expect(listed.map(item => [item.conversation, item.text])).toEqual([
      ['t-trip', 'topic'],
      ['main', 'in'],
    ]);
  });
});
