// The bug-report trace (chat/trace.ts): what each conversation's model said and what its pages were told, bounded,
// with image data and secrets left out; with MOSE_TRACE_DIR also one JSONL file per conversation.
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAIN } from '@mose/protocol';
import { describe, expect, it } from 'vitest';
import { redact, TraceRecorder } from '../../src/chat/trace.ts';
import { loadConfig } from '../../src/config.ts';
import { conversationsHarness } from './helpers/harness.ts';

describe('the turn trace', () => {
  it('keeps no image data or secrets, cuts long text and keeps the last frames only', () => {
    expect(
      redact({
        apiKey: 'sk-1',
        headers: { authorization: 'Bearer x' },
        image: 'data:image/png;base64,AAAA',
        url: 'data:image/png;base64,AAAA',
        text: 'x'.repeat(1200),
        bytes: new Uint8Array([1, 2]),
      }),
    ).toEqual({
      apiKey: '[omitted]',
      headers: { authorization: '[omitted]' },
      image: '[omitted]',
      url: '[omitted]',
      text: `${'x'.repeat(1000)}…`,
      bytes: '[omitted]',
    });
    const trace = new TraceRecorder({ limit: 2 });
    for (const n of [1, 2, 3]) trace.record('event', n === 2 ? 't1' : MAIN, { n });
    expect(trace.frames().map(frame => frame.frame)).toEqual([{ n: 2 }, { n: 3 }]);
    expect(trace.frames('t1').map(frame => frame.frame)).toEqual([{ n: 2 }]);
  });

  it('records a turn’s call, the model’s stream and the page events, to a file per conversation', async () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'mose-trace-')), 'trace');
    const trace = new TraceRecorder({ dir });
    const t = conversationsHarness([{ text: 'Hello there' }], { trace });
    await t.conversations.main.send('hi');
    await t.conversations.main.idle();
    const frames = trace.frames(MAIN);
    expect(frames.find(frame => frame.kind === 'request')?.frame).toMatchObject({ model: expect.any(String) });
    const model = frames.filter(frame => frame.kind === 'model').map(frame => (frame.frame as { type: string }).type);
    expect(model).toContain('text-delta');
    expect(model).toContain('finish-step');
    const events = frames.filter(frame => frame.kind === 'event').map(frame => (frame.frame as { t: string }).t);
    expect(events).toContain('chat.item');
    expect(events).toContain('chat.turn');
    const lines = readFileSync(join(dir, 'main.jsonl'), 'utf8').trim().split('\n');
    expect(lines).toHaveLength(frames.length);
    expect(JSON.parse(lines[0]!)).toMatchObject({ conversation: MAIN });
  });

  it('goes on in memory when the file cannot be written, and reads its folder from MOSE_TRACE_DIR', () => {
    const blocker = join(mkdtempSync(join(tmpdir(), 'mose-trace-')), 'file');
    writeFileSync(blocker, '');
    const logs: string[] = [];
    const trace = new TraceRecorder({ dir: join(blocker, 'trace'), log: line => logs.push(line) });
    trace.record('event', MAIN, { n: 1 });
    trace.record('event', MAIN, { n: 2 });
    expect(trace.frames()).toHaveLength(2);
    expect(logs).toHaveLength(1);
    expect(loadConfig({ MOSE_TRACE_DIR: ' /data/trace ' }).traceDir).toBe('/data/trace');
    expect(loadConfig({}).traceDir).toBeUndefined();
  });
});
