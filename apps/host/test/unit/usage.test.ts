// Settings → Usage without a model: one row per model call in an append-only file, the totals for the last 5 hours,
// today (from local midnight in the user's zone) and the last 7 days, turns counted once however many calls they
// made, and rows older than 7 days dropped from the file. Each row names its use, service and model (older rows:
// unclassified); speech input adds a row per transcribed utterance.
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { tokenUse, totalUsage, UsageLog, type UsageRow, usageByUse } from '../../src/model/usage.ts';

const HOUR = 3_600_000;
const use = (input: number, output: number, cached = 0, reasoning = 0) => ({ input, cached, output, reasoning });
const dir = () => mkdtempSync(join(tmpdir(), 'mose-usage-'));
const chat = { use: 'chat', service: 'chatgpt', model: 'gpt-6.2' } as const;
const none = { input: 0, cached: 0, output: 0, reasoning: 0, turns: 0 };

describe('token totals', () => {
  // 2026-12-07 10:00 in Shanghai (UTC+8).
  const now = Date.parse('2026-12-07T02:00:00Z');
  const zone = 'Asia/Shanghai';

  it('sums each window and counts a turn once, hidden calls adding tokens only', () => {
    const rows: UsageRow[] = [
      { at: now - HOUR, turn: 't1', ...use(100, 10, 80, 5) },
      { at: now - HOUR + 1000, turn: 't1', ...use(200, 20, 150, 0) },
      { at: now - 2 * HOUR, ...use(50, 5) },
      // 09:00 the day before in Shanghai: in 7 days, not today.
      { at: now - 25 * HOUR, turn: 't0', ...use(1000, 100) },
      // 8 days ago, and one in the future: in no window.
      { at: now - 8 * 24 * HOUR, turn: 'old', ...use(9, 9) },
      { at: now + HOUR, turn: 'future', ...use(9, 9) },
    ];
    expect(totalUsage(rows, now, zone)).toEqual({
      last5h: { input: 350, cached: 230, output: 35, reasoning: 5, turns: 1 },
      today: { input: 350, cached: 230, output: 35, reasoning: 5, turns: 1 },
      last7d: { input: 1350, cached: 230, output: 135, reasoning: 5, turns: 2 },
    });
  });

  it('starts today at local midnight', () => {
    // 07:00 and 00:30 in Shanghai are today; 23:30 the day before is not. In UTC (now 02:00) all three are yesterday.
    const rows: UsageRow[] = [
      { at: now - 3 * HOUR, turn: 'a', ...use(1, 0) },
      { at: now - 9.5 * HOUR, turn: 'b', ...use(2, 0) },
      { at: now - 10.5 * HOUR, turn: 'c', ...use(4, 0) },
    ];
    const totals = totalUsage(rows, now, zone);
    expect(totals.today).toMatchObject({ input: 3, turns: 2 });
    expect(totalUsage(rows, now, 'UTC').today).toMatchObject({ input: 0, turns: 0 });
  });

  it('reads the AI SDK’s usage, missing counts as 0', () => {
    expect(
      tokenUse({
        inputTokens: 120,
        outputTokens: 30,
        inputTokenDetails: { noCacheTokens: 20, cacheReadTokens: 100, cacheWriteTokens: 0 },
        outputTokenDetails: { textTokens: 10, reasoningTokens: 20 },
      }),
    ).toEqual(use(120, 30, 100, 20));
    expect(tokenUse({ inputTokens: undefined, outputTokens: 5 })).toEqual(use(0, 5));
    expect(tokenUse(undefined)).toEqual(use(0, 0));
  });
});

describe('the usage log', () => {
  it('appends a row per call, keeps them across a restart, and skips a call with no tokens', () => {
    const file = join(dir(), 'usage.jsonl');
    let now = Date.parse('2026-12-07T02:00:00Z');
    const log = new UsageLog({ file, log: () => {}, now: () => now, zone: () => 'UTC' });
    log.record(use(10, 2), chat, 't1');
    log.record(use(20, 3), chat, 't1');
    log.record(use(5, 1), chat);
    log.record(use(0, 0), chat, 't2');
    expect(readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(3);
    now += 60_000;
    const again = new UsageLog({ file, log: () => {}, now: () => now, zone: () => 'UTC' });
    expect(again.totals().last5h).toEqual({ input: 35, cached: 0, output: 6, reasoning: 0, turns: 1 });
  });

  it('drops rows older than 7 days and unreadable lines from the file', () => {
    const file = join(dir(), 'usage.jsonl');
    const now = Date.parse('2026-12-07T02:00:00Z');
    const old = { at: now - 8 * 24 * HOUR, turn: 'old', ...use(1, 1) };
    const recent = { at: now - HOUR, turn: 'new', ...use(2, 2) };
    writeFileSync(file, `${JSON.stringify(old)}\nnot json\n${JSON.stringify(recent)}\n{"at":`);
    const log = new UsageLog({ file, log: () => {}, now: () => now });
    expect(readFileSync(file, 'utf8')).toBe(`${JSON.stringify(recent)}\n`);
    expect(log.totals().last7d).toMatchObject({ input: 2, turns: 1 });
  });

  it('drops rows as they age, at most once an hour', () => {
    const file = join(dir(), 'usage.jsonl');
    let now = Date.parse('2026-12-07T02:00:00Z');
    const log = new UsageLog({ file, log: () => {}, now: () => now });
    log.record(use(1, 1), chat, 'a');
    now += 7 * 24 * HOUR + 1;
    log.record(use(2, 2), chat, 'b');
    const lines = readFileSync(file, 'utf8').trim().split('\n');
    expect(lines.map(line => JSON.parse(line).turn)).toEqual(['b']);
    expect(log.totals().last7d).toMatchObject({ input: 2, turns: 1 });
  });
});

describe('usage by use', () => {
  const now = Date.parse('2026-12-07T02:00:00Z');
  const background = { use: 'background', service: 's-7f3a', model: 'openai/gpt-5-mini' } as const;
  const browser = { use: 'browser', service: 's-7f3a', model: 'openai/gpt-5' } as const;

  it('writes the use, service and model into each row, and speech input as audio', () => {
    const file = join(dir(), 'usage.jsonl');
    const log = new UsageLog({ file, log: () => {}, now: () => now });
    log.record(use(10, 2), chat, 't1');
    log.record(use(5, 1), background);
    log.speech({ service: 'chatgpt', model: 'chatgpt-dictation', ms: 2300 });
    expect(
      readFileSync(file, 'utf8')
        .trim()
        .split('\n')
        .map(line => JSON.parse(line)),
    ).toEqual([
      { at: now, turn: 't1', use: 'chat', service: 'chatgpt', model: 'gpt-6.2', ...use(10, 2) },
      { at: now, use: 'background', service: 's-7f3a', model: 'openai/gpt-5-mini', ...use(5, 1) },
      { at: now, use: 'stt', service: 'chatgpt', model: 'chatgpt-dictation', ms: 2300 },
    ]);
    // Speech input adds no tokens.
    expect(log.totals().last5h).toEqual({ input: 15, cached: 0, output: 3, reasoning: 0, turns: 1 });
  });

  it('splits each window by use, then by service and model, most tokens first; a turn counts once per use', () => {
    const rows: UsageRow[] = [
      { at: now - HOUR, turn: 't1', ...chat, ...use(100, 10) },
      { at: now - HOUR + 1, turn: 't1', ...chat, ...use(50, 5) },
      // The browser agent's calls count with the chat turn that started it, under browser.
      { at: now - HOUR + 2, turn: 't1', ...browser, ...use(30, 3) },
      { at: now - 2 * HOUR, turn: 't2', ...chat, model: 'gpt-6.2-mini', ...use(500, 1) },
      // A hidden call on the background model; a scheduled run's turn on it.
      { at: now - 2 * HOUR, ...background, ...use(7, 1) },
      { at: now - 3 * HOUR, turn: 'run', ...background, ...use(8, 2) },
      { at: now - 3 * HOUR, use: 'stt', service: 'chatgpt', model: 'chatgpt-dictation', ms: 1500 },
      { at: now - 3 * HOUR, use: 'stt', service: 's-91c2', model: 'whisper-1', ms: 4000 },
      { at: now - 30 * HOUR, use: 'stt', service: 'chatgpt', model: 'chatgpt-dictation', ms: 1000 },
    ];
    const presets: Record<string, string> = { chatgpt: 'chatgpt', 's-7f3a': 'gateway' };
    const byUse = usageByUse(rows, now, 'UTC', service => presets[service]);
    expect(byUse.last5h.chat).toEqual({
      input: 650,
      cached: 0,
      output: 16,
      reasoning: 0,
      turns: 2,
      models: [
        { service: 'chatgpt', preset: 'chatgpt', model: 'gpt-6.2-mini', ...use(500, 1), turns: 1 },
        { service: 'chatgpt', preset: 'chatgpt', model: 'gpt-6.2', ...use(150, 15), turns: 1 },
      ],
    });
    expect(byUse.last5h.browser).toMatchObject({ input: 30, turns: 1, models: [{ model: 'openai/gpt-5', turns: 1 }] });
    expect(byUse.last5h.background).toMatchObject({
      input: 15,
      output: 3,
      turns: 1,
      models: [{ service: 's-7f3a', preset: 'gateway', model: 'openai/gpt-5-mini', input: 15, turns: 1 }],
    });
    expect(byUse.last5h.unclassified).toEqual(none);
    // A removed service (no preset) keeps its id.
    expect(byUse.last5h.stt).toEqual({
      ms: 5500,
      count: 2,
      models: [
        { service: 's-91c2', model: 'whisper-1', ms: 4000, count: 1 },
        { service: 'chatgpt', preset: 'chatgpt', model: 'chatgpt-dictation', ms: 1500, count: 1 },
      ],
    });
    expect(byUse.last7d.stt).toMatchObject({ ms: 6500, count: 3 });
    expect(totalUsage(rows, now, 'UTC').last5h).toMatchObject({ input: 695, turns: 3 });
  });

  it('reads rows written before uses were kept, and counts them as unclassified', () => {
    const file = join(dir(), 'usage.jsonl');
    const old = { at: now - HOUR, turn: 'old', ...use(40, 4) };
    const half = { at: now - HOUR, use: 'chat', ...use(1, 1) };
    const odd = { at: now - HOUR, use: 'telepathy', model: 'x', ...use(2, 2) };
    writeFileSync(file, `${[old, half, odd].map(row => JSON.stringify(row)).join('\n')}\n`);
    const log = new UsageLog({ file, log: () => {}, now: () => now });
    log.record(use(10, 1), chat, 'new');
    const { tokens, byUse } = log.state([{ id: 'chatgpt', preset: 'chatgpt' }]);
    expect(tokens.last5h).toMatchObject({ input: 53, output: 8, turns: 2 });
    expect(byUse?.last5h.unclassified).toEqual({ ...use(43, 7), turns: 1 });
    expect(byUse?.last5h.chat).toMatchObject({
      input: 10,
      turns: 1,
      models: [{ service: 'chatgpt', preset: 'chatgpt', model: 'gpt-6.2' }],
    });
    // Nothing dropped: the file stays as it was, plus the new row.
    expect(readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(4);
  });

  it('drops old speech rows with the rest after 7 days', () => {
    const file = join(dir(), 'usage.jsonl');
    let at = now;
    const log = new UsageLog({ file, log: () => {}, now: () => at });
    log.speech({ service: 'chatgpt', model: 'chatgpt-dictation', ms: 900 });
    at += 7 * 24 * HOUR + 1;
    log.speech({ service: 'chatgpt', model: 'chatgpt-dictation', ms: 1200 });
    expect(
      readFileSync(file, 'utf8')
        .trim()
        .split('\n')
        .map(line => JSON.parse(line).ms),
    ).toEqual([1200]);
    expect(log.state().byUse?.last7d.stt).toMatchObject({ ms: 1200, count: 1 });
  });
});
