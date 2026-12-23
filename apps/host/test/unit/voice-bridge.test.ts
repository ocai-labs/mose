// /voice over a fake connection and a fake speech service: stt.start first, not-configured without a saved service,
// a broken protocol answered bad-request, audio past STT_MAX_MS dropped but the rest transcribed, a service that
// breaks mid-utterance answered at once, partials coalesced, the start and time limits, the per-sign-in socket cap,
// an early close aborting the utterance, a second start answered busy, odd byte counts realigned across frames, and
// the happy path with partials. Then the real listener: /voice opens only signed in and from the page's own origin,
// and carries one utterance.
import { mkdtempSync } from 'node:fs';
import type http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STT_MAX_MS, type SttServerFrame } from '@mose/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Accounts } from '../../src/server/accounts.ts';
import { createHostServer } from '../../src/server/http.ts';
import { Pages } from '../../src/server/pages.ts';
import { VncBridge } from '../../src/server/vnc.ts';
import {
  MAX_SOCKETS_PER_SESSION,
  PARTIAL_INTERVAL_MS,
  STT_MAX_BYTES,
  STT_START_TIMEOUT_MS,
  STT_WALL_MS,
  VoiceBridge,
} from '../../src/server/voice.ts';
import type { WebSocketConnection } from '../../src/server/websocket.ts';
import { type SttAdapter, SttError, type SttService, type SttSession } from '../../src/voice/stt.ts';
import { conversationsHarness } from './helpers/harness.ts';
import { until } from './helpers/scripted-model.ts';

const SERVICE: SttService = { baseUrl: 'https://api.openai.com/v1', model: 'm', apiKey: 'sk-x' };

/** A fake service: records what each session got; finish answers `result` (a text, or an SttError's code). */
function fakeAdapter(result: string | SttError = 'hello', partials = false) {
  interface Record {
    pushed: Buffer[];
    finished: boolean;
    aborted: boolean;
    session: SttSession;
  }
  const sessions: Record[] = [];
  const adapter: SttAdapter = {
    partials,
    open: () => {
      const record: Record = {
        pushed: [],
        finished: false,
        aborted: false,
        session: {
          push: pcm => record.pushed.push(Buffer.from(pcm)),
          finish: async () => {
            record.finished = true;
            if (partials) record.session.onPartial?.('hel', 2);
            if (result instanceof SttError) throw result;
            return result;
          },
          abort: () => {
            record.aborted = true;
          },
        },
      };
      sessions.push(record);
      return record.session;
    },
  };
  return { adapter, sessions };
}

function socket() {
  const frames: SttServerFrame[] = [];
  const closed: number[] = [];
  const ws = {
    bufferedBytes: 0,
    onText: (_text: string) => {},
    onBinary: (_data: Buffer) => {},
    onClose: () => {},
    send: (text: string) => frames.push(JSON.parse(text)),
    close(code = 1000) {
      if (closed.length) return;
      closed.push(code);
      ws.onClose();
    },
  };
  return { ws, frames, closed, text: (value: object | string) => ws.onText(JSON.stringify(value)) };
}

function bridge(options: { service?: () => SttService | undefined; adapter?: SttAdapter } = {}) {
  const logs: string[] = [];
  const transcribed: { service: SttService; ms: number }[] = [];
  const fake = fakeAdapter();
  const voice = new VoiceBridge({
    service: options.service ?? (() => SERVICE),
    adapter: () => options.adapter ?? fake.adapter,
    sessionActive: () => true,
    log: line => logs.push(line),
    transcribed: (service, ms) => transcribed.push({ service, ms }),
  });
  const s = socket();
  voice.attach(s.ws as unknown as WebSocketConnection, 'session');
  return { voice, logs, transcribed, ...s, sessions: fake.sessions };
}

describe('the /voice bridge', () => {
  it('transcribes one utterance: ready, audio, end, final, then closes', async () => {
    const { adapter, sessions } = fakeAdapter('hello there', true);
    const b = bridge({ adapter });
    b.text({ t: 'stt.start', purpose: 'dictate', language: 'zh' });
    expect(b.frames).toEqual([{ t: 'stt.ready', partials: true }]);
    b.ws.onBinary(Buffer.alloc(16_000, 1));
    b.ws.onBinary(Buffer.alloc(16_000, 2));
    b.text({ t: 'stt.end' });
    await until(() => b.closed.length === 1);
    expect(b.frames).toEqual([
      { t: 'stt.ready', partials: true },
      { t: 'stt.partial', text: 'hel', stable: 2 },
      { t: 'stt.final', text: 'hello there', durationMs: 1000 },
    ]);
    expect(b.closed).toEqual([1000]);
    expect(Buffer.concat(sessions[0]!.pushed).length).toBe(32_000);
    expect(b.logs.join('\n')).not.toContain('hello there');
    expect(b.voice.count).toBe(0);
    // Settings → Usage counts the audio on the service it was transcribed on.
    expect(b.transcribed).toEqual([{ service: SERVICE, ms: 1000 }]);
  });

  it('answers not-configured when no service is saved, and no-key when it has none', () => {
    const none = bridge({ service: () => undefined });
    none.text({ t: 'stt.start', purpose: 'dictate' });
    expect(none.frames).toEqual([{ t: 'stt.error', code: 'not-configured' }]);
    expect(none.closed).toEqual([1000]);
    const keyless = bridge({
      service: () => {
        throw new SttError('no-key');
      },
    });
    keyless.text({ t: 'stt.start', purpose: 'dictate' });
    expect(keyless.frames).toEqual([{ t: 'stt.error', code: 'no-key' }]);
  });

  it('answers bad-request to anything but stt.start first, and closes', () => {
    for (const first of [{ t: 'stt.end' }, 'not json', { t: 'stt.start', purpose: 'call' }]) {
      const b = bridge();
      if (typeof first === 'string') b.ws.onText(first);
      else b.text(first);
      expect(b.frames).toEqual([{ t: 'stt.error', code: 'bad-request' }]);
      expect(b.closed).toEqual([1000]);
    }
    const audio = bridge();
    audio.ws.onBinary(Buffer.alloc(4));
    expect(audio.frames).toEqual([{ t: 'stt.error', code: 'bad-request' }]);
    expect(audio.sessions).toEqual([]);
  });

  it('answers busy to a second stt.start and keeps the first utterance', async () => {
    const b = bridge();
    b.text({ t: 'stt.start', purpose: 'dictate' });
    b.text({ t: 'stt.start', purpose: 'dictate' });
    expect(b.frames).toEqual([
      { t: 'stt.ready', partials: false },
      { t: 'stt.error', code: 'busy' },
    ]);
    b.ws.onBinary(Buffer.alloc(2));
    b.text({ t: 'stt.end' });
    await until(() => b.closed.length === 1);
    expect(b.frames.at(-1)).toEqual({ t: 'stt.final', text: 'hello', durationMs: 0 });
    expect(b.sessions).toHaveLength(1);
  });

  it('at STT_MAX_MS of audio, drops the rest and still transcribes what came', async () => {
    expect(STT_MAX_BYTES).toBe((STT_MAX_MS / 1000) * 32_000);
    const b = bridge();
    b.text({ t: 'stt.start', purpose: 'dictate' });
    const frame = Buffer.alloc(3200);
    for (let i = 0; i < 6000; i++) b.ws.onBinary(frame);
    // The page's auto-stop overshoots a little: the extra audio is dropped, not the utterance.
    b.ws.onBinary(Buffer.alloc(1600));
    b.text({ t: 'stt.end' });
    await until(() => b.closed.length === 1);
    expect(b.frames.at(-1)).toEqual({ t: 'stt.final', text: 'hello', durationMs: STT_MAX_MS });
    expect(b.frames.some(frame => frame.t === 'stt.error')).toBe(false);
    expect(Buffer.concat(b.sessions[0]!.pushed).length).toBe(STT_MAX_BYTES);
    expect(b.sessions[0]?.aborted).toBe(false);
  });

  it('answers stt.error at once when the service breaks before stt.end', () => {
    const b = bridge();
    b.text({ t: 'stt.start', purpose: 'dictate' });
    b.ws.onBinary(Buffer.alloc(64));
    b.sessions[0]!.session.onError?.('network');
    expect(b.frames).toEqual([
      { t: 'stt.ready', partials: false },
      { t: 'stt.error', code: 'network' },
    ]);
    expect(b.closed).toEqual([1000]);
    expect(b.sessions[0]?.aborted).toBe(true);
    // Audio still in flight goes nowhere.
    b.ws.onBinary(Buffer.alloc(64));
    expect(b.sessions[0]?.pushed).toHaveLength(1);
  });

  it('passes partials on at most every PARTIAL_INTERVAL_MS, the latest winning, and clips them', () => {
    vi.useFakeTimers();
    try {
      const { adapter, sessions } = fakeAdapter('done', true);
      const b = bridge({ adapter });
      b.text({ t: 'stt.start', purpose: 'dictate' });
      const session = sessions[0]!.session;
      for (let i = 1; i <= 50; i++) session.onPartial?.(`word ${i}`, 4);
      expect(b.frames.filter(frame => frame.t === 'stt.partial')).toEqual([
        { t: 'stt.partial', text: 'word 1', stable: 4 },
      ]);
      vi.advanceTimersByTime(PARTIAL_INTERVAL_MS);
      session.onPartial?.('x'.repeat(20_000), 20_000);
      vi.advanceTimersByTime(PARTIAL_INTERVAL_MS);
      const partials = b.frames.filter(frame => frame.t === 'stt.partial');
      expect(partials.slice(0, 2)).toEqual([
        { t: 'stt.partial', text: 'word 1', stable: 4 },
        { t: 'stt.partial', text: 'word 50', stable: 4 },
      ]);
      expect(partials[2]).toEqual({ t: 'stt.partial', text: 'x'.repeat(8000), stable: 8000 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails a socket that never sends stt.start, and ends an utterance that runs past its time', async () => {
    vi.useFakeTimers();
    try {
      const idle = bridge();
      vi.advanceTimersByTime(STT_START_TIMEOUT_MS);
      expect(idle.frames).toEqual([{ t: 'stt.error', code: 'bad-request' }]);
      expect(idle.closed).toEqual([1000]);

      const long = bridge();
      long.text({ t: 'stt.start', purpose: 'dictate' });
      long.ws.onBinary(Buffer.alloc(3200));
      await vi.advanceTimersByTimeAsync(STT_WALL_MS);
      expect(long.frames.at(-1)).toEqual({ t: 'stt.final', text: 'hello', durationMs: 100 });
      expect(long.closed).toEqual([1000]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps at most MAX_SOCKETS_PER_SESSION sockets open for one sign-in', () => {
    const voice = new VoiceBridge({ service: () => SERVICE, sessionActive: () => true, log: () => {} });
    const sockets = Array.from({ length: MAX_SOCKETS_PER_SESSION + 1 }, () => socket());
    for (const s of sockets) voice.attach(s.ws as unknown as WebSocketConnection, 'session');
    expect(sockets.at(-1)?.frames).toEqual([{ t: 'stt.error', code: 'busy' }]);
    expect(sockets.at(-1)?.closed).toEqual([1013]);
    expect(voice.count).toBe(MAX_SOCKETS_PER_SESSION);
    const other = socket();
    voice.attach(other.ws as unknown as WebSocketConnection, 'another');
    expect(other.closed).toEqual([]);
    voice.close();
  });

  it('aborts the utterance when the page closes early, and sends nothing', () => {
    const b = bridge();
    b.text({ t: 'stt.start', purpose: 'dictate' });
    b.ws.onBinary(Buffer.alloc(64));
    b.ws.close(1001);
    expect(b.sessions[0]?.aborted).toBe(true);
    expect(b.sessions[0]?.finished).toBe(false);
    expect(b.frames).toEqual([{ t: 'stt.ready', partials: false }]);
    expect(b.voice.count).toBe(0);
  });

  it('passes on the service’s failure as its code', async () => {
    const { adapter } = fakeAdapter(new SttError('invalid-key'));
    const b = bridge({ adapter });
    b.text({ t: 'stt.start', purpose: 'dictate' });
    b.text({ t: 'stt.end' });
    await until(() => b.closed.length === 1);
    expect(b.frames.at(-1)).toEqual({ t: 'stt.error', code: 'invalid-key' });
    expect(b.logs).toEqual(['[voice] Dictation failed: invalid-key']);
    // A failed utterance is not counted.
    expect(b.transcribed).toEqual([]);
  });

  it('keeps samples whole when a frame has an odd number of bytes', () => {
    const b = bridge();
    b.text({ t: 'stt.start', purpose: 'dictate' });
    b.ws.onBinary(Buffer.from([1, 2, 3]));
    b.ws.onBinary(Buffer.from([4]));
    b.ws.onBinary(Buffer.from([5, 6, 7]));
    const pushed = b.sessions[0]!.pushed;
    expect(pushed.every(pcm => pcm.length % 2 === 0)).toBe(true);
    expect(Buffer.concat(pushed)).toEqual(Buffer.from([1, 2, 3, 4, 5, 6]));
  });

  it('closes the sockets of a session that has ended within a minute, and on sign-out', () => {
    vi.useFakeTimers();
    try {
      const active = new Set(['live']);
      const voice = new VoiceBridge({ service: () => SERVICE, sessionActive: id => active.has(id), log: () => {} });
      const live = socket();
      const gone = socket();
      const out = socket();
      voice.attach(live.ws as unknown as WebSocketConnection, 'live');
      voice.attach(gone.ws as unknown as WebSocketConnection, 'gone');
      voice.attach(out.ws as unknown as WebSocketConnection, 'live');
      for (const s of [live, gone, out]) s.text({ t: 'stt.start', purpose: 'dictate' });
      vi.advanceTimersByTime(60_000);
      expect(gone.closed).toEqual([4401]);
      voice.closeSession('live');
      expect(live.closed).toEqual([4401]);
      expect(out.closed).toEqual([4401]);
      voice.close();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('/voice on the host’s listener', () => {
  let server: http.Server | undefined;
  afterEach(() => server?.close());

  it('opens only signed in and from the page’s origin, and carries one utterance', async () => {
    const accounts = new Accounts();
    const h = conversationsHarness([]);
    const pages = new Pages({
      conversations: h.conversations,
      agentName: () => 'Mose',
      model: () => ({}),
      holder: () => 'none',
      takeover: () => {},
      handBack: () => {},
      sessionActive: id => accounts.isActive(id),
      log: () => {},
    });
    const vnc = new VncBridge({
      spawn: () => {
        throw new Error('no box');
      },
      sessionActive: id => accounts.isActive(id),
      log: () => {},
    });
    const { adapter, sessions } = fakeAdapter('typed by voice');
    const voice = new VoiceBridge({
      service: () => SERVICE,
      adapter: () => adapter,
      sessionActive: id => accounts.isActive(id),
      log: () => {},
    });
    server = createHostServer({
      accounts,
      pages,
      vnc,
      voice,
      webDist: mkdtempSync(join(tmpdir(), 'mose-voice-web-')),
      log: () => {},
    });
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const url = `${base.replace('http', 'ws')}/voice`;
    const opens = (headers: Record<string, string>) =>
      new Promise<WebSocket | undefined>(resolve => {
        const ws = new WebSocket(url, { headers } as never);
        ws.onopen = () => resolve(ws);
        ws.onerror = () => resolve(undefined);
      });
    expect(await opens({ origin: base })).toBeUndefined();
    const setup = await fetch(`${base}/api/auth/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ username: 'ada', password: 'correct horse' }),
    });
    const cookie = setup.headers.get('set-cookie')!.split(';')[0]!;
    expect(await opens({ origin: 'https://evil.example', cookie })).toBeUndefined();
    const ws = (await opens({ origin: base, cookie }))!;
    expect(ws).toBeDefined();
    const frames: SttServerFrame[] = [];
    ws.onmessage = event => frames.push(JSON.parse(String(event.data)));
    const closed = new Promise<void>(resolve => {
      ws.onclose = () => resolve();
    });
    ws.send(JSON.stringify({ t: 'stt.start', purpose: 'dictate' }));
    await until(() => frames.length === 1);
    ws.send(new Uint8Array(3200));
    ws.send(JSON.stringify({ t: 'stt.end' }));
    await closed;
    expect(frames).toEqual([
      { t: 'stt.ready', partials: false },
      { t: 'stt.final', text: 'typed by voice', durationMs: 100 },
    ]);
    expect(Buffer.concat(sessions[0]!.pushed).length).toBe(3200);
    voice.close();
    vnc.close();
    pages.close();
  });
});
