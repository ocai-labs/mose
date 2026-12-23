// Checkpoints without a model: the hidden call is a script. The rules are the host's: quotes are checked
// against the segment, browser segments and unverified quotes become untrusted, secrets are dropped, NOW is guarded,
// a failed call leaves the cursor, one flush at a time, and each conversation keeps its own cursor.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAIN } from '@mose/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { TranscriptStore } from '../../src/chat/transcript.ts';
import {
  CHECKPOINT_KEY,
  type CheckpointAnswer,
  type CheckpointCursor,
  Checkpoints,
  checkpointDue,
  type ExtractedItem,
  RETRY_MS,
  verifiedLine,
  verifyItems,
} from '../../src/memory/checkpoint.ts';
import type { SegmentMessage } from '../../src/memory/checkpoint-segment.ts';
import { appendJournal, journalHeading, readJournal } from '../../src/memory/journal.ts';
import { Memory } from '../../src/memory/memory.ts';
import { containsSecrets } from '../../src/memory/secrets.ts';
import { serialized } from '../../src/memory/serial.ts';
import type { ObjectCall, ObjectCaller, ObjectResult } from '../../src/model/object.ts';
import { localDate } from '../../src/shared/time.ts';

const item = (extra: Partial<ExtractedItem> = {}): ExtractedItem => ({
  type: 'preference',
  confidence: 'high',
  claim: 'User prefers aisle seats',
  quote: 'I prefer aisle seats',
  src: 'u1',
  durable: true,
  trusted: true,
  ...extra,
});

const messages: SegmentMessage[] = [
  { id: 'u1', role: 'user', text: 'I prefer aisle seats, \n avoid red-eye flights' },
  { id: 'a1', role: 'assistant', text: 'okay, from now on choose an aisle seat. ' },
  {
    id: 'u2',
    role: 'user',
    text: 'from now on check shipping on the official website first, do not use third-party aggregators',
  },
];

/** A rule just big enough to test the injected check. */
const standingRule = (text: string) =>
  /\b(?:always|never|from now on|every time|whenever)\b/iu.test(text) && !/\d{4}[-./]\d{1,2}/u.test(text);

describe('verified extraction', () => {
  it('verifies quotes in the cited message, searches only when the id is unknown, and normalizes whitespace and NFKC', () => {
    const [match, mismatch, unknown, normalized, wrongEverywhere, tooShort] = verifyItems(
      [
        item(),
        item({ src: 'a1' }), // a known id without the quote: not verified, even though u1 has it
        item({
          src: 'msg-7',
          quote: 'from now on check shipping on the official website first',
          type: 'procedural',
          claim: 'check shipping on the official website first',
        }),
        item({ quote: '“seats, avoid red-eye flights”', claim: 'User avoids red-eye flights' }), // re-spaced, quoted
        item({ quote: 'I prefer window seats', claim: 'User prefers window seats' }),
        item({ quote: 'I' }),
      ],
      messages,
    );
    expect(match).toMatchObject({ verified: true, src: 'u1' });
    expect(mismatch).toMatchObject({ verified: false, src: 'a1' });
    expect(unknown).toMatchObject({ verified: true, src: 'u2' });
    expect(normalized).toMatchObject({ verified: true, src: 'u1', quote: 'seats, avoid red-eye flights' });
    expect(wrongEverywhere?.verified).toBe(false);
    expect(tooShort?.verified).toBe(false);
    // Full-width forms match their NFKC form.
    expect(
      verifyItems([item({ quote: 'ＡＢＣ１２３', src: 'x' })], [{ id: 'x', role: 'user', text: 'number ABC123 ok' }])[0]
        ?.verified,
    ).toBe(true);
  });

  it('lowers an item only the assistant said, unless it is the assistant’s own commitment', () => {
    const chat: SegmentMessage[] = [
      { id: 'u1', role: 'user', text: 'book the hotel near the station' },
      { id: 'a1', role: 'assistant', text: 'You like quiet rooms. I will book the hotel near the station by Friday.' },
    ];
    const [said, promise, both, searched] = verifyItems(
      [
        item({ claim: 'User likes quiet rooms', quote: 'You like quiet rooms', src: 'a1' }),
        item({
          type: 'commitment',
          claim: 'Book the hotel by Friday',
          quote: 'I will book the hotel near the station by Friday',
          src: 'a1',
        }),
        item({ type: 'fact', claim: 'The hotel is near the station', quote: 'the hotel near the station', src: 'a1' }),
        item({ type: 'fact', claim: 'The hotel is near the station', quote: 'the hotel near the station', src: '?' }),
      ],
      chat,
    );
    expect(said).toMatchObject({ verified: true, trusted: false, confidence: 'low' });
    expect(promise).toMatchObject({ verified: true, trusted: true, confidence: 'high' });
    // The user said it too: the user's words carry it.
    expect(both).toMatchObject({ verified: true, trusted: true, confidence: 'high', src: 'a1' });
    // An unknown id is looked up in the user's messages first.
    expect(searched).toMatchObject({ verified: true, trusted: true, src: 'u1' });
  });

  it('drops items that carry a secret, verified or not', () => {
    expect(
      verifyItems(
        [item({ claim: 'password is hunter2', quote: 'password is hunter2' }), item({ claim: 'key sk-abc123def' })],
        [{ id: 'u1', role: 'user', text: 'password is hunter2' }],
      ),
    ).toEqual([]);
  });

  it('keeps an assistant’s standing-rule acknowledgement for the journal but never as a durable item', () => {
    const chat: SegmentMessage[] = [
      { id: 'u1', role: 'user', text: 'from now on check the official website first. send the quote to Sam by Friday' },
      {
        id: 'a1',
        role: 'assistant',
        text: 'okay, from now on I check the official website first. I will 2026-10-24 send the quote to Sam.',
      },
    ];
    const [ack, dated, user] = verifyItems(
      [
        item({
          type: 'commitment',
          claim: 'assistant will check the site',
          quote: 'okay, from now on I check the official website first',
          src: 'a1',
        }),
        item({
          type: 'commitment',
          claim: 'send the quote to Sam',
          quote: 'I will 2026-10-24 send the quote to Sam',
          src: 'a1',
        }),
        item({
          type: 'commitment',
          claim: 'send the quote to Sam by Friday',
          quote: 'send the quote to Sam by Friday',
          src: 'u1',
        }),
      ],
      chat,
      standingRule,
    );
    expect(ack).toMatchObject({ verified: true, durable: false });
    expect(dated).toMatchObject({ verified: true, durable: true });
    expect(user).toMatchObject({ verified: true, durable: true });
    // Without the check (the default) nothing is a standing rule.
    expect(verifyItems([item({ type: 'commitment', quote: 'okay, from now on', src: 'a1' })], chat)[0]?.durable).toBe(
      true,
    );
  });
});

describe('when a checkpoint is due', () => {
  const at = 1_000_000;
  it('needs a turn; 6 turns or 40k tokens at any point; 5 idle minutes only on the timer', () => {
    expect(checkpointDue({ now: at + 3_600_000, idleSince: at, turns: 0, tokens: 90_000 }, 'timer')).toBe(false);
    expect(checkpointDue({ now: at, turns: 6, tokens: 0 }, 'turnEnd')).toBe(true);
    expect(checkpointDue({ now: at, turns: 1, tokens: 40_000 }, 'turnEnd')).toBe(true);
    expect(checkpointDue({ now: at, turns: 5, tokens: 39_999 }, 'turnEnd')).toBe(false);
    expect(checkpointDue({ now: at + 5 * 60_000, idleSince: at, turns: 1, tokens: 0 }, 'turnEnd')).toBe(false);
    expect(checkpointDue({ now: at + 5 * 60_000 - 1, idleSince: at, turns: 1, tokens: 0 }, 'timer')).toBe(false);
    expect(checkpointDue({ now: at + 5 * 60_000, idleSince: at, turns: 1, tokens: 0 }, 'timer')).toBe(true);
  });
});

// The flush end to end, over a real transcript and memory directory -------------------------------------------------

type Step = CheckpointAnswer | { failed: string } | (() => Promise<ObjectResult<unknown>>);

const directories: string[] = [];
const memories: Memory[] = [];
afterEach(async () => {
  for (const memory of memories.splice(0)) {
    await memory.git.flush();
    memory.close();
  }
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function setup(script: Step[] = [], o: { isStandingRule?: (text: string) => boolean } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'mose-checkpoint-'));
  directories.push(directory);
  const transcript = new TranscriptStore(':memory:');
  transcript.createTopic('topic-1', 'Trip to Lisbon');
  const memory = new Memory(join(directory, 'memory'), join(directory, 'index.db'));
  memories.push(memory);
  const calls: ObjectCall<unknown>[] = [];
  const logs: string[] = [];
  const clock = { now: Date.now() };
  const objects: ObjectCaller = {
    async object<T>(call: ObjectCall<T>): Promise<ObjectResult<T>> {
      calls.push(call as ObjectCall<unknown>);
      const step = script.shift();
      if (!step) return { failed: true, reason: 'script ran out' };
      if (typeof step === 'function') return (await step()) as ObjectResult<T>;
      if ('failed' in step) return { failed: true, reason: step.failed };
      return { value: call.schema.parse(step) };
    },
  };
  const checkpoints = new Checkpoints({
    transcript,
    memory,
    objects,
    now: () => clock.now,
    log: line => logs.push(line),
    ...(o.isStandingRule && { isStandingRule: o.isStandingRule }),
  });
  let turns = 0;
  /** One finished turn: the user's message and the agent's answer. */
  const turn = (
    conversation: string,
    user: string,
    agent: string,
    extra: { browser?: boolean; running?: boolean } = {},
  ) => {
    const store = transcript.forConversation(conversation);
    const id = `t${++turns}`;
    store.beginTurn(id);
    const at = new Date(clock.now).toISOString();
    store.upsertItem({ id: `u${turns}`, kind: 'user', text: user, at, turnId: id });
    store.upsertItem({
      id: `a${turns}`,
      kind: 'agent',
      text: agent,
      done: true,
      at,
      turnId: id,
      phase: 'final_answer',
    });
    if (extra.browser) store.markBrowserUsed(id);
    if (!extra.running) store.endTurn(id, 'completed');
    return { turnId: id, user: `u${turns}`, agent: `a${turns}` };
  };
  const cursor = (conversation = MAIN) =>
    transcript.forConversation(conversation).getJson<CheckpointCursor>(CHECKPOINT_KEY);
  const signal = new AbortController().signal;
  return { transcript, memory, checkpoints, calls, logs, clock, turn, cursor, signal };
}

const answer = (extra: Partial<CheckpointAnswer> = {}): CheckpointAnswer => ({
  summaryMarkdown: 'User talked about seats.',
  items: [],
  nowChanges: [],
  ...extra,
});

describe('a checkpoint flush', () => {
  it('journals the summary with a heading and the verified lines, and notes durable items in the inbox', async () => {
    const t = setup([
      answer({
        items: [
          item({ src: 'u1' }),
          item({ claim: 'User likes coffee', quote: 'I like coffee', src: 'u1' }), // nowhere: unverified
          item({ type: 'event', claim: 'assistant confirmed', quote: 'okay, noted', src: 'a1', durable: false }),
        ],
      }),
      answer({ summaryMarkdown: 'User also likes window seats on short hops.' }),
    ]);
    const { turnId } = t.turn(MAIN, 'I prefer aisle seats on long flights', 'okay, noted');
    const result = await t.checkpoints.flush(MAIN, { signal: t.signal });
    expect(result?.summary).toBe('User talked about seats.');

    const call = t.calls[0]!;
    expect(call.role).toBe('background');
    expect(call.prompt).toContain('"id":"u1"');
    expect(call.prompt).toContain('I prefer aisle seats on long flights');

    const journal = readJournal(t.memory, localDate(t.clock.now));
    const heading = journalHeading(t.clock.now, t.clock.now, 'Main chat');
    expect(heading).toMatch(/^## \d\d:\d\d–\d\d:\d\d · Main chat$/u);
    expect(journal).toBe(
      `${heading}\n\nUser talked about seats.\n\n### Verified extraction\n\n` +
        `- [preference|high] User prefers aisle seats · quote: "I prefer aisle seats" · src: u1\n` +
        // Only the assistant said it: still a verified quote, but low (and untrusted, were it durable).
        `- [event|low] assistant confirmed · quote: "okay, noted" · src: a1\n`,
    );
    expect(journal).not.toContain('coffee');
    expect(
      t.memory.store.readInbox().map(e => ({ text: e.text, trust: e.trust, turn: e.turnId, item: e.itemId })),
    ).toEqual([
      { text: '[preference|high] User prefers aisle seats', trust: 'trusted', turn: turnId, item: 'u1' },
      // Unverified: kept only as an untrusted, low-confidence candidate.
      {
        text: '[preference|low] User likes coffee',
        trust: 'untrusted',
        turn: 'checkpoint',
        item: expect.stringMatching(/^checkpoint-/u),
      },
    ]);
    expect(t.cursor()).toMatchObject({ itemSeq: t.transcript.itemSeq(MAIN, 'a1'), turns: 0, tokens: 0 });
    // A second entry is appended under its own heading; nothing new means no call.
    t.turn(MAIN, 'and a window seat for short hops', 'sure');
    t.clock.now += 60_000;
    await t.checkpoints.flush(MAIN, { signal: t.signal });
    expect(readJournal(t.memory, localDate(t.clock.now)).match(/^## /gmu)).toHaveLength(2);
    expect(t.calls[1]!.prompt).not.toContain('"id":"u1"');
    expect(t.calls[1]!.prompt).toContain('Already recorded');
    expect(await t.checkpoints.flush(MAIN, { signal: t.signal })).toBeUndefined();
    expect(t.calls).toHaveLength(2);
  });

  it('marks everything from a segment with a browser turn untrusted, and leaves NOW alone', async () => {
    const t = setup([answer({ items: [item({ src: 'u1' })], nowChanges: [{ op: 'add', text: 'book the flight' }] })]);
    t.turn(MAIN, 'I prefer aisle seats', 'okay', { browser: true });
    await t.checkpoints.flush(MAIN, { signal: t.signal });
    expect(t.calls[0]!.prompt).toContain('"browserTurn":true');
    expect(t.memory.store.readInbox().map(e => e.trust)).toEqual(['untrusted']);
    expect(t.memory.store.read('NOW.md')).toBe('# NOW\n');
  });

  it('distrusts everything from a browser turn until the next window starts, and changes NOW only then', async () => {
    const t = setup([
      answer({ items: [item({ src: 'u1' })], nowChanges: [{ op: 'add', text: 'book the flight' }] }),
      answer({
        items: [item({ claim: 'User likes green tea', quote: 'I like green tea', src: 'u2' })],
        nowChanges: [{ op: 'add', text: 'buy green tea' }],
      }),
      answer({
        items: [item({ claim: 'User likes black coffee', quote: 'I like black coffee', src: 'u3' })],
        nowChanges: [{ op: 'add', text: 'buy black coffee' }],
      }),
    ]);
    t.checkpoints.windowStarted(MAIN, 1);
    t.turn(MAIN, 'I prefer aisle seats', 'okay', { browser: true });
    await t.checkpoints.flush(MAIN, { signal: t.signal });
    expect(t.cursor()?.browserSince).toBe(t.transcript.itemSeq(MAIN, 'u1'));
    // The next segment has no browser turn of its own, but the window does.
    t.turn(MAIN, 'I like green tea', 'noted');
    await t.checkpoints.flush(MAIN, { signal: t.signal });
    expect(t.calls[1]!.prompt).not.toContain('browserTurn');
    expect(t.memory.store.readInbox().map(e => e.trust)).toEqual(['untrusted', 'untrusted']);
    expect(t.memory.store.read('NOW.md')).toBe('# NOW\n');
    // A new window trusts again.
    t.checkpoints.windowStarted(MAIN, 9);
    expect(t.cursor()?.browserSince).toBeUndefined();
    t.turn(MAIN, 'I like black coffee', 'noted');
    await t.checkpoints.flush(MAIN, { signal: t.signal });
    expect(t.memory.store.readInbox().map(e => e.trust)).toEqual(['untrusted', 'untrusted', 'trusted']);
    expect(t.memory.store.read('NOW.md')).toContain('- [ ] buy black coffee');
  });

  it('checks NOW changes like any rewrite of NOW.md, and never ticks a pinned row', async () => {
    const now = '# NOW\n- [ ] 📌 pinned errand\n- [ ] first errand\n- [ ] second errand\n';
    const t = setup([
      // Two of four lines gone is more than a third: the whole change set is refused.
      answer({
        nowChanges: [
          { op: 'remove', text: 'first errand' },
          { op: 'remove', text: 'second errand' },
        ],
      }),
      answer({ nowChanges: [{ op: 'add', text: `plan the trip ${'with many details '.repeat(300)}` }] }),
      answer({ nowChanges: [{ op: 'done', text: '📌 pinned errand' }] }),
    ]);
    t.memory.store.writeWhole('NOW.md', now);
    for (const text of ['remove both', 'add a long one', 'tick the pin']) {
      t.turn(MAIN, text, 'ok');
      t.clock.now += 1000;
      await t.checkpoints.flush(MAIN, { signal: t.signal });
    }
    expect(t.calls).toHaveLength(3);
    expect(t.memory.store.read('NOW.md')).toBe(now);
    expect(t.logs.filter(line => line.includes('checkpoint NOW changes refused'))).toEqual([
      expect.stringContaining('More than one third'),
      expect.stringContaining('Over budget'),
    ]);
  });

  it('adds, ticks and removes NOW rows, with one date, and refuses standing rules', async () => {
    const t = setup(
      [
        answer({
          nowChanges: [
            { op: 'add', text: 'always choose an aisle seat' },
            { op: 'add', text: '- [ ] send the quote to Sam by Friday (2026-01-01)' },
            { op: 'done', text: 'renew passport' },
            { op: 'remove', text: 'old errand' },
            { op: 'remove', text: '📌 pinned errand' },
            { op: 'add', text: 'my password is hunter2' },
          ],
        }),
      ],
      { isStandingRule: standingRule },
    );
    t.memory.store.writeWhole(
      'NOW.md',
      '# NOW\n\n- [ ] renew passport (2026-11-01)\n- [ ] old errand\n- [ ] 📌 pinned errand\n',
    );
    t.turn(MAIN, 'send the quote to Sam by Friday', 'will do');
    await t.checkpoints.flush(MAIN, { signal: t.signal });
    expect(t.memory.store.read('NOW.md')).toBe(
      `# NOW\n\n- [x] renew passport (2026-11-01)\n- [ ] 📌 pinned errand\n- [ ] send the quote to Sam by Friday (${localDate(t.clock.now)})\n`,
    );
  });

  it('does not note what the same window already noted, and resets that at a new window', async () => {
    const t = setup([
      answer({
        items: [item({ type: 'fact', claim: 'User lives in Portland', quote: 'I live in Portland', src: 'u1' })],
      }),
      answer({
        items: [item({ type: 'fact', claim: 'User lives in Portland', quote: 'I live in Portland', src: 'u2' })],
      }),
    ]);
    t.checkpoints.windowStarted(MAIN, 0);
    t.turn(MAIN, 'I live in Portland', 'noted');
    t.memory.note('User lives in Portland, works at a design studio.', {
      conversation: MAIN,
      turnId: 't1',
      itemId: 'tool-1',
      browserUsed: false,
    });
    // A note in another conversation does not count.
    t.memory.note('User has a cat', { conversation: 'topic-1', turnId: 'tx', itemId: 'tool-2', browserUsed: false });
    await t.checkpoints.flush(MAIN, { signal: t.signal });
    expect(t.memory.store.readInbox()).toHaveLength(2);

    t.clock.now += 1000;
    t.checkpoints.windowStarted(MAIN, t.transcript.itemSeq(MAIN, 'a1')!);
    t.clock.now += 1000;
    t.turn(MAIN, 'I live in Portland, still', 'ok');
    await t.checkpoints.flush(MAIN, { signal: t.signal });
    expect(t.memory.store.readInbox().map(e => e.text)).toContain('[fact|high] User lives in Portland');
  });

  it('leaves the cursor where it was when the call fails, and tries again only after a pause', async () => {
    const t = setup([{ failed: 'model down' }, answer()]);
    t.turn(MAIN, 'hello there', 'hi');
    const before = t.cursor();
    t.checkpoints.turnEnded(MAIN, { turnId: 't1', now: t.clock.now });
    expect(await t.checkpoints.flush(MAIN, { signal: t.signal })).toBeUndefined();
    expect(t.cursor()).toMatchObject({ itemSeq: before?.itemSeq ?? 0, turns: 1 });
    expect(readJournal(t.memory, localDate(t.clock.now))).toBe('');
    expect(t.logs.join('\n')).toContain('model down');
    // Enough turns for a checkpoint, but the failure holds it back for RETRY_MS.
    for (let n = 2; n <= 6; n++) t.checkpoints.turnEnded(MAIN, { turnId: `t${n}`, now: t.clock.now });
    expect(t.checkpoints.due(MAIN, t.clock.now, 'turnEnd')).toBe(false);
    t.clock.now += RETRY_MS;
    expect(t.checkpoints.due(MAIN, t.clock.now, 'turnEnd')).toBe(true);
    expect((await t.checkpoints.flush(MAIN, { signal: t.signal }))?.summary).toBe('User talked about seats.');
    expect(t.cursor()).toMatchObject({ itemSeq: t.transcript.itemSeq(MAIN, 'a1'), turns: 0 });
  });

  it('runs one flush at a time per conversation: a second call gets the running one', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const t = setup([
      async () => {
        await gate;
        return { value: answer() };
      },
    ]);
    t.turn(MAIN, 'hello there', 'hi');
    t.checkpoints.turnEnded(MAIN, { turnId: 't1', now: t.clock.now });
    const first = t.checkpoints.flush(MAIN, { signal: t.signal });
    const second = t.checkpoints.flush(MAIN, { signal: t.signal });
    expect(second).toBe(first);
    expect(t.checkpoints.due(MAIN, t.clock.now + 3_600_000, 'timer')).toBe(false);
    // A turn that ends while the call runs still counts afterwards.
    t.turn(MAIN, 'one more thing', 'yes');
    t.checkpoints.turnEnded(MAIN, { turnId: 't2', now: t.clock.now });
    release();
    await first;
    expect(t.calls).toHaveLength(1);
    expect(t.cursor()).toMatchObject({ itemSeq: t.transcript.itemSeq(MAIN, 'a1'), turns: 1 });
  });

  it('keeps a cursor per conversation and titles a topic’s entry with its title', async () => {
    const t = setup([answer({ summaryMarkdown: 'Planned Lisbon.' }), answer({ summaryMarkdown: 'Chatted.' })]);
    t.turn('topic-1', 'plan three days in Lisbon', 'here is a plan');
    t.turn(MAIN, 'good morning', 'morning!');
    for (const [conversation, turnId] of [
      ['topic-1', 't1'],
      [MAIN, 't2'],
    ] as const)
      for (let n = 0; n < 6; n++) t.checkpoints.turnEnded(conversation, { turnId: `${turnId}-${n}`, now: t.clock.now });
    expect(t.checkpoints.due('topic-1', t.clock.now, 'turnEnd')).toBe(true);
    await t.checkpoints.flush('topic-1', { signal: t.signal });
    expect(t.checkpoints.due('topic-1', t.clock.now, 'turnEnd')).toBe(false);
    expect(t.checkpoints.due(MAIN, t.clock.now, 'turnEnd')).toBe(true);
    expect(t.calls[0]!.prompt).toContain('Lisbon');
    expect(t.calls[0]!.prompt).not.toContain('good morning');
    expect(t.cursor(MAIN)?.itemSeq ?? 0).toBe(0);
    await t.checkpoints.flush(MAIN, { signal: t.signal });
    const journal = readJournal(t.memory, localDate(t.clock.now));
    expect(journal).toMatch(/· Trip to Lisbon\n\nPlanned Lisbon\./u);
    expect(journal).toMatch(/· Main chat\n\nChatted\./u);
  });

  it('stops before a turn that is still running, and counts tokens as context growth', async () => {
    const t = setup([answer()]);
    t.turn(MAIN, 'first question', 'first answer');
    t.turn(MAIN, 'second question', 'thinking…', { running: true });
    await t.checkpoints.flush(MAIN, { signal: t.signal });
    expect(t.calls[0]!.prompt).not.toContain('second question');
    expect(t.cursor()?.itemSeq).toBe(t.transcript.itemSeq(MAIN, 'a1'));

    t.checkpoints.turnEnded(MAIN, { turnId: 'x1', tokens: 10_000, now: t.clock.now });
    t.checkpoints.turnEnded(MAIN, { turnId: 'x1', tokens: 99_000, now: t.clock.now }); // counted once
    t.checkpoints.turnEnded(MAIN, { turnId: 'x2', tokens: 30_000, now: t.clock.now });
    expect(t.cursor()).toMatchObject({ turns: 2, tokens: 20_000 });
    expect(t.checkpoints.due(MAIN, t.clock.now, 'turnEnd')).toBe(false);
    // A new window: its smaller context is the new baseline, and the item cursor stays where it was.
    const seq = t.cursor()?.itemSeq;
    t.checkpoints.windowStarted(MAIN, 42);
    t.checkpoints.turnEnded(MAIN, { turnId: 'x3', tokens: 8_000, now: t.clock.now });
    expect(t.cursor()).toMatchObject({ itemSeq: seq, windowStart: 42, turns: 3, tokens: 20_000, used: 8_000 });
    t.checkpoints.turnEnded(MAIN, { turnId: 'x4', tokens: 28_000, now: t.clock.now });
    expect(t.checkpoints.due(MAIN, t.clock.now, 'turnEnd')).toBe(true);
  });
});

describe('a checkpoint flush, its edges', () => {
  it('writes inside the memory queue: a consolidation, remember or forget that runs holds it back', async () => {
    const t = setup([answer()]);
    let release!: () => void;
    const held = serialized(t.memory, () => new Promise<void>(resolve => (release = resolve)));
    t.turn(MAIN, 'hello there', 'hi');
    const flushing = t.checkpoints.flush(MAIN, { signal: t.signal });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(t.calls).toHaveLength(1);
    expect(readJournal(t.memory, localDate(t.clock.now))).toBe('');
    release();
    await held;
    expect((await flushing)?.summary).toBe('User talked about seats.');
    expect(readJournal(t.memory, localDate(t.clock.now))).toContain('User talked about seats.');
  });

  it('stops at the prompt’s size cap and moves the cursor only past what it sent; the rest is due at once', async () => {
    const t = setup([answer(), answer()]);
    const long = 'many words '.repeat(350);
    for (let n = 1; n <= 15; n++) {
      const { turnId } = t.turn(MAIN, `question ${n} ${long}`, `answer ${n} ${long}`);
      t.checkpoints.turnEnded(MAIN, { turnId, now: t.clock.now });
    }
    await t.checkpoints.flush(MAIN, { signal: t.signal });
    const first = t.calls[0]!.prompt;
    expect(first).toContain('"id":"u1"');
    expect(first).not.toContain('"id":"a15"');
    expect(first).not.toMatch(/older ones are not listed/u);
    const cursor = t.cursor()!;
    expect(cursor.itemSeq).toBeLessThan(t.transcript.itemSeq(MAIN, 'a15')!);
    expect(cursor.turns).toBe(15);
    expect(t.checkpoints.due(MAIN, t.clock.now, 'turnEnd')).toBe(true);
    await t.checkpoints.flush(MAIN, { signal: t.signal });
    const second = t.calls[1]!.prompt;
    expect(second).toContain('"id":"a15"');
    expect(second).not.toContain('"id":"u1"');
    // Every message went to exactly one of the two calls.
    for (let n = 1; n <= 15; n++)
      for (const id of [`u${n}`, `a${n}`])
        expect([first, second].filter(prompt => prompt.includes(`"id":"${id}"`))).toHaveLength(1);
    expect(t.cursor()).toMatchObject({ itemSeq: t.transcript.itemSeq(MAIN, 'a15'), turns: 0 });
  });

  it('moves past a part without text and starts the counters again, without a call', async () => {
    const t = setup();
    const store = t.transcript.forConversation(MAIN);
    store.beginTurn('t-empty');
    store.upsertItem({
      id: 'x1',
      kind: 'agent',
      text: '',
      done: true,
      at: new Date().toISOString(),
      turnId: 't-empty',
    });
    store.endTurn('t-empty', 'failed');
    t.checkpoints.turnEnded(MAIN, { turnId: 't-empty', now: t.clock.now });
    expect(t.checkpoints.due(MAIN, t.clock.now + 6 * 60_000, 'timer')).toBe(true);
    expect(await t.checkpoints.flush(MAIN, { signal: t.signal })).toBeUndefined();
    expect(t.calls).toEqual([]);
    expect(t.cursor()).toMatchObject({ itemSeq: t.transcript.itemSeq(MAIN, 'x1'), turns: 0 });
    expect(t.checkpoints.due(MAIN, t.clock.now + 6 * 60_000, 'timer')).toBe(false);
  });

  it('stops before a message whose turn has not started, or that is still pending', async () => {
    const t = setup([answer()]);
    t.turn(MAIN, 'first question', 'first answer');
    const store = t.transcript.forConversation(MAIN);
    const at = new Date().toISOString();
    // Queued for a turn that has no turns row yet.
    store.upsertItem({ id: 'q1', kind: 'user', text: 'queued question', at, turnId: 'not-yet' });
    await t.checkpoints.flush(MAIN, { signal: t.signal });
    expect(t.calls[0]!.prompt).toContain('first answer');
    expect(t.calls[0]!.prompt).not.toContain('queued question');
    expect(t.cursor()?.itemSeq).toBe(t.transcript.itemSeq(MAIN, 'a1'));

    // A message sent into a turn that ended, still waiting for the model.
    const other = setup([answer()]);
    const { turnId } = other.turn(MAIN, 'first question', 'first answer');
    const otherStore = other.transcript.forConversation(MAIN);
    otherStore.addPending({ id: 'p1', turnId, message: { role: 'user', content: 'steered message' } });
    otherStore.upsertItem({ id: 'p1', kind: 'user', text: 'steered message', at, turnId });
    otherStore.upsertItem({ id: 'a-late', kind: 'agent', text: 'late', done: true, at, turnId, phase: 'final_answer' });
    await other.checkpoints.flush(MAIN, { signal: other.signal });
    expect(other.calls[0]!.prompt).not.toContain('steered message');
    expect(other.calls[0]!.prompt).not.toContain('late');
    expect(other.cursor()?.itemSeq).toBe(other.transcript.itemSeq(MAIN, 'a1'));
  });

  it('writes nothing for a conversation deleted while the call ran, and does not make its meta again', async () => {
    let remove = () => {};
    const t = setup([
      async () => {
        remove();
        return { value: answer({ items: [item({ src: 'u1' })], nowChanges: [{ op: 'add', text: 'book it' }] }) };
      },
    ]);
    remove = () => t.transcript.deleteConversation('topic-1');
    const { turnId } = t.turn('topic-1', 'I prefer aisle seats', 'okay');
    t.checkpoints.turnEnded('topic-1', { turnId, now: t.clock.now });
    expect(await t.checkpoints.flush('topic-1', { signal: t.signal })).toBeUndefined();
    expect(t.calls).toHaveLength(1);
    expect(readJournal(t.memory, localDate(t.clock.now))).toBe('');
    expect(t.memory.store.readInbox()).toEqual([]);
    expect(t.memory.store.read('NOW.md')).toBe('# NOW\n');
    expect(t.cursor('topic-1')).toBeUndefined();
  });

  it('reports the last model message it covers, to the caller and to every listener', async () => {
    const t = setup([answer(), answer({ summaryMarkdown: 'Second part.' })]);
    const seen: [string, number][] = [];
    const off = t.checkpoints.onFlushed((conversation, result) => seen.push([conversation, result.throughSeq]));
    const store = t.transcript.forConversation(MAIN);
    const first = t.turn(MAIN, 'first question', 'first answer');
    store.appendMessages(first.turnId, [
      { role: 'user', content: 'first question' },
      { role: 'assistant', content: 'first answer' },
    ]);
    t.checkpoints.turnEnded(MAIN, { turnId: first.turnId, now: t.clock.now });
    const firstEnd = store.lastMessageSeq();
    // The next turn is running and has written its input already: not covered.
    const second = t.turn(MAIN, 'second question', 'thinking', { running: true });
    store.appendMessages(second.turnId, [{ role: 'user', content: 'second question' }]);
    expect(await t.checkpoints.flush(MAIN, { signal: t.signal })).toMatchObject({ throughSeq: firstEnd });
    expect(seen).toEqual([[MAIN, firstEnd]]);

    store.appendMessages(second.turnId, [{ role: 'assistant', content: 'done' }]);
    store.endTurn(second.turnId, 'completed');
    off();
    const result = await t.checkpoints.flush(MAIN, { signal: t.signal });
    expect(result).toMatchObject({ summary: 'Second part.', throughSeq: store.lastMessageSeq() });
    expect(seen).toHaveLength(1);
  });

  it('keeps an unverified candidate whatever the time is (its source never reads as a card number)', async () => {
    const t = setup([answer({ items: [item({ claim: 'User likes coffee', quote: 'I like coffee', src: 'u1' })] })]);
    while (!containsSecrets(String(t.clock.now))) t.clock.now++;
    t.turn(MAIN, 'I prefer aisle seats', 'okay');
    await t.checkpoints.flush(MAIN, { signal: t.signal });
    expect(t.memory.store.readInbox().map(entry => entry.text)).toEqual(['[preference|low] User likes coffee']);
  });

  it('leaves the cursor, and writes no journal, when the inbox cannot be written', async () => {
    const t = setup([answer({ items: [item({ src: 'u1' })] }), answer({ items: [item({ src: 'u1' })] })]);
    t.turn(MAIN, 'I prefer aisle seats', 'okay');
    const append = t.memory.store.appendInbox.bind(t.memory.store);
    t.memory.store.appendInbox = () => {
      throw new Error('EPERM: operation not permitted, rename');
    };
    expect(await t.checkpoints.flush(MAIN, { signal: t.signal })).toBeUndefined();
    expect(t.logs.join('\n')).toContain('inbox write failed');
    expect(readJournal(t.memory, localDate(t.clock.now))).toBe('');
    expect(t.cursor()?.itemSeq ?? 0).toBe(0);
    t.memory.store.appendInbox = append;
    t.clock.now += RETRY_MS;
    expect(await t.checkpoints.flush(MAIN, { signal: t.signal })).toBeDefined();
    expect(t.memory.store.readInbox()).toHaveLength(1);
    expect(readJournal(t.memory, localDate(t.clock.now))).toContain('User talked about seats.');
  });
});

describe('the journal line', () => {
  it('reads [type|confidence] claim · quote · src', () => {
    expect(verifiedLine({ ...item(), verified: true })).toBe(
      '- [preference|high] User prefers aisle seats · quote: "I prefer aisle seats" · src: u1',
    );
  });
});

describe('the journal', () => {
  it('is one file per day under journal/, entries appended under their own heading', () => {
    const t = setup();
    expect(readJournal(t.memory, '2026-12-07')).toBe('');
    appendJournal(t.memory, '2026-12-07', '## 09:00–09:10 · Main chat\n\nFirst.');
    appendJournal(t.memory, '2026-12-07', 'Second, without a heading.');
    appendJournal(t.memory, '2026-12-07', '   ');
    const text = t.memory.store.read('journal/2026-12-07.md');
    expect(text).toMatch(/^## 09:00–09:10 · Main chat\n\nFirst\.\n\n## \d\d:\d\d\n\nSecond, without a heading\.\n$/u);
    expect(readJournal(t.memory, '2026-12-07')).toBe(text);
    expect(() => appendJournal(t.memory, '../SOUL', 'x')).toThrow(/Invalid journal date/u);
  });

  it('spells out the start date when an entry began on an earlier day', () => {
    const at = Date.parse('2026-12-07T12:00:00Z');
    expect(journalHeading(at - 3 * 86_400_000, at, 'Topic\nwith a newline')).toMatch(
      /^## \d{4}-\d\d-\d\d \d\d:\d\d–\d\d:\d\d · Topic with a newline$/u,
    );
  });
});
