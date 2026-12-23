// Dictation: the microphone's audio as 16 kHz PCM, one utterance over /voice, the composer's
// mic and recording bar, and Try it on Settings → AI services' Speech input row. Fictional data only.
import { STT_SAMPLE_RATE, type SttErrorCode, SttErrorCodeSchema } from '@mose/protocol';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { Composer } from '@/components/chat-view/composer.tsx';
import { DictationBar, dictating, MicButton } from '@/components/chat-view/voice.tsx';
import { TryItButton, TryItResult, type TryItState } from '@/components/settings/try-it.tsx';
import type { DictationState } from '@/hooks/use-dictation.ts';
import { AppContext } from '@/lib/connection/context.ts';
import { type AppState, Session } from '@/lib/connection/session.ts';
import { microphoneError, microphoneProblem } from '@/lib/voice/capture.ts';
import { formatDuration, insertDictation, partialParts, settingsFix, sttErrorText } from '@/lib/voice/dictation.ts';
import { CHUNK_MS, int16Bytes, PcmChunker, PcmResampler, toInt16 } from '@/lib/voice/pcm.ts';
import { Utterance, UtteranceError, type VoiceSocketLike } from '@/lib/voice/utterance.ts';
import { type FakeSocket, fakeTransport, settle, turnOf } from './helpers.tsx';

// ── PCM ──

const sine = (rate: number, hz: number, seconds: number) =>
  Float32Array.from(
    { length: Math.round(rate * seconds) },
    (_, index) => 0.5 * Math.sin((2 * Math.PI * hz * index) / rate),
  );

/** Each sign change counts once: a tone of f Hz crosses zero 2f times a second. */
const crossings = (samples: Int16Array) => {
  let count = 0;
  for (let index = 1; index < samples.length; index++) if (samples[index - 1]! < 0 !== samples[index]! < 0) count++;
  return count;
};

describe('the microphone as 16 kHz PCM', () => {
  it('turns floats into signed 16-bit samples, clipping what is out of range', () => {
    expect(toInt16(0)).toBe(0);
    expect(toInt16(1)).toBe(32767);
    expect(toInt16(-1)).toBe(-32768);
    expect(toInt16(2)).toBe(32767);
    expect(toInt16(-3)).toBe(-32768);
    expect(toInt16(0.5)).toBe(16384);
    expect(toInt16(Number.NaN)).toBe(0);
  });

  it('writes the samples little-endian', () => {
    const bytes = new Uint8Array(int16Bytes(Int16Array.from([1, -2, 0x1234])));
    expect([...bytes]).toEqual([0x01, 0x00, 0xfe, 0xff, 0x34, 0x12]);
  });

  it('goes from 48 kHz to 16 kHz: a third as many samples, the same tone', () => {
    const out = new PcmResampler(48_000, STT_SAMPLE_RATE).push(sine(48_000, 440, 1));
    expect(out.length).toBe(16_000);
    // 440 Hz crosses zero 880 times a second, whatever the rate.
    expect(Math.abs(crossings(out) - 880)).toBeLessThanOrEqual(2);
    // A constant stays the same value.
    expect([...new PcmResampler(48_000, STT_SAMPLE_RATE).push(new Float32Array(30).fill(0.25))]).toEqual(
      new Array(10).fill(8192),
    );
  });

  it('gives the same samples however the input is cut, at a rate that does not divide evenly', () => {
    const input = sine(44_100, 300, 0.5);
    const whole = new PcmResampler(44_100, STT_SAMPLE_RATE).push(input);
    const pieces = new PcmResampler(44_100, STT_SAMPLE_RATE);
    const parts: number[] = [];
    for (let at = 0; at < input.length; at += 128) parts.push(...pieces.push(input.subarray(at, at + 128)));
    expect(parts).toEqual([...whole]);
    expect(Math.abs(whole.length - 8000)).toBeLessThanOrEqual(1);
    expect(Math.abs(crossings(whole) - 300)).toBeLessThanOrEqual(2);
  });

  it('goes up from an 8 kHz microphone by interpolating', () => {
    const out = new PcmResampler(8000, STT_SAMPLE_RATE).push(sine(8000, 200, 1));
    expect(Math.abs(out.length - 16_000)).toBeLessThanOrEqual(2);
    expect(Math.abs(crossings(out) - 400)).toBeLessThanOrEqual(2);
    expect([...new PcmResampler(8000, STT_SAMPLE_RATE).push(Float32Array.from([0, 0.5, 1]))]).toEqual([
      0, 8192, 16384, 24575,
    ]);
  });

  it('posts 100 ms chunks (3,200 bytes) as they fill, and what is left on flush', () => {
    const chunker = new PcmChunker(48_000, STT_SAMPLE_RATE);
    // 128-sample render quanta, as an AudioWorklet gets them: 250 ms of audio.
    const input = sine(48_000, 440, 0.25);
    const chunks: ArrayBuffer[] = [];
    for (let at = 0; at < input.length; at += 128) chunks.push(...chunker.push(input.subarray(at, at + 128)));
    expect(CHUNK_MS).toBe(100);
    expect(chunks.length).toBe(2);
    expect(chunks.every(chunk => chunk.byteLength === 3200)).toBe(true);
    expect(chunker.flush()?.byteLength).toBe(1600);
    expect(chunker.flush()).toBeUndefined();
  });
});

// ── /voice ──

class FakeVoiceSocket implements VoiceSocketLike {
  binaryType = 'blob';
  readyState = 0;
  sent: (string | ArrayBuffer)[] = [];
  closed = false;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  send(data: string | ArrayBuffer) {
    this.sent.push(data);
  }
  close() {
    this.closed = true;
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  receive(frame: Record<string, unknown> | string) {
    this.onmessage?.({ data: typeof frame === 'string' ? frame : JSON.stringify(frame) });
  }
  /** The text frames, parsed; binary ones as their size. */
  frames() {
    return this.sent.map(data => (typeof data === 'string' ? JSON.parse(data) : data.byteLength));
  }
}

function utterance(options: { onPartial?(text: string, stable: number): void; finalTimeoutMs?: number } = {}) {
  const socket = new FakeVoiceSocket();
  const spoken = new Utterance({ purpose: 'dictate', openSocket: () => socket, ...options });
  return { socket, spoken };
}
const pcm = (bytes = 3200) => new ArrayBuffer(bytes);
const codeOf = (promise: Promise<unknown>) =>
  promise.then(
    () => 'resolved',
    (error: unknown) => (error instanceof UtteranceError ? error.code : String(error)),
  );

describe('one utterance over /voice', () => {
  it('starts, holds the audio until the host is ready, streams it, ends and gets the transcript', async () => {
    const { socket, spoken } = utterance();
    expect(socket.binaryType).toBe('arraybuffer');
    spoken.push(pcm());
    socket.open();
    spoken.push(pcm(1600));
    expect(socket.frames()).toEqual([{ t: 'stt.start', purpose: 'dictate' }]);
    socket.receive({ t: 'stt.ready', partials: false });
    await expect(spoken.ready).resolves.toBe(false);
    spoken.push(pcm(800));
    expect(socket.frames()).toEqual([{ t: 'stt.start', purpose: 'dictate' }, 3200, 1600, 800]);
    const result = spoken.end();
    expect(socket.frames().at(-1)).toEqual({ t: 'stt.end' });
    // Audio after the end is not sent.
    spoken.push(pcm());
    expect(socket.sent.length).toBe(5);
    socket.receive({ t: 'stt.final', text: 'Buy milk', durationMs: 1700 });
    await expect(result).resolves.toEqual({ text: 'Buy milk', durationMs: 1700 });
    expect(socket.closed).toBe(true);
  });

  it('hands over partial text with its stable part, and ignores frames it does not know', async () => {
    const partials: [string, number][] = [];
    const { socket, spoken } = utterance({ onPartial: (text, stable) => partials.push([text, stable]) });
    socket.open();
    socket.receive({ t: 'stt.ready', partials: true });
    expect(await spoken.ready).toBe(true);
    socket.receive({ t: 'stt.partial', text: '买牛', stable: 1 });
    socket.receive('not json');
    socket.receive({ t: 'stt.partial', text: 'x', stable: -1 });
    socket.receive({ t: 'stt.clip', itemId: 'i1' });
    socket.receive({ t: 'stt.partial', text: '买牛奶', stable: 9 });
    expect(partials).toEqual([
      ['买牛', 1],
      ['买牛奶', 3],
    ]);
    spoken.end();
    socket.receive({ t: 'stt.final', text: '买牛奶', durationMs: 900 });
    await expect(spoken.result).resolves.toMatchObject({ text: '买牛奶' });
  });

  it('sends stt.end after the held audio when the user stops before the host is ready', async () => {
    const { socket, spoken } = utterance();
    socket.open();
    spoken.push(pcm());
    const result = spoken.end();
    expect(socket.frames()).toEqual([{ t: 'stt.start', purpose: 'dictate' }]);
    socket.receive({ t: 'stt.ready', partials: false });
    expect(socket.frames()).toEqual([{ t: 'stt.start', purpose: 'dictate' }, 3200, { t: 'stt.end' }]);
    socket.receive({ t: 'stt.final', text: 'Hi', durationMs: 100 });
    await expect(result).resolves.toMatchObject({ text: 'Hi' });
  });

  it("fails with the host's code, before or after the end, and closes", async () => {
    const early = utterance();
    early.socket.open();
    early.socket.receive({ t: 'stt.error', code: 'not-configured' });
    expect(await codeOf(early.spoken.ready)).toBe('not-configured');
    expect(await codeOf(early.spoken.result)).toBe('not-configured');
    expect(early.socket.closed).toBe(true);

    const late = utterance();
    late.socket.open();
    late.socket.receive({ t: 'stt.ready', partials: false });
    const result = late.spoken.end();
    late.socket.receive({ t: 'stt.error', code: 'invalid-key' });
    expect(await codeOf(result)).toBe('invalid-key');
  });

  it('fails as closed when the socket goes before the answer, and as timeout when the host is silent', async () => {
    const dropped = utterance();
    dropped.socket.open();
    dropped.socket.onclose?.({});
    expect(await codeOf(dropped.spoken.result)).toBe('closed');

    vi.useFakeTimers();
    try {
      const silent = utterance({ finalTimeoutMs: 1000 });
      silent.socket.open();
      silent.socket.receive({ t: 'stt.ready', partials: false });
      const result = silent.spoken.end();
      vi.advanceTimersByTime(1001);
      expect(await codeOf(result)).toBe('timeout');
      expect(silent.socket.closed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels by closing the socket, sending no end', async () => {
    const { socket, spoken } = utterance();
    socket.open();
    socket.receive({ t: 'stt.ready', partials: false });
    spoken.push(pcm());
    spoken.cancel();
    expect(socket.closed).toBe(true);
    expect(socket.frames()).toEqual([{ t: 'stt.start', purpose: 'dictate' }, 3200]);
    expect(await codeOf(spoken.result)).toBe('closed');
    // A frame after the cancel changes nothing.
    socket.receive({ t: 'stt.final', text: 'late', durationMs: 1 });
    expect(await codeOf(spoken.result)).toBe('closed');
  });
});

// ── Words ──

describe('dictation in words', () => {
  it('has a message for every error code, pointing to Settings → AI services where it is fixed', () => {
    const codes = [...SttErrorCodeSchema.options, 'closed'] as const;
    const texts = codes.map(code => sttErrorText(code));
    expect(texts.every(text => text.length > 10)).toBe(true);
    expect(new Set(texts).size).toBe(codes.length);
    for (const code of ['not-configured', 'no-key', 'invalid-key', 'model-unavailable'] satisfies SttErrorCode[])
      expect(sttErrorText(code)).toContain('Settings → AI services');
    expect(settingsFix('not-configured')).toBe(true);
    expect(settingsFix('no-key')).toBe(true);
    expect(settingsFix('timeout')).toBe(false);
  });

  it('explains a plain http address, a browser that cannot record, and a refused microphone', () => {
    expect(microphoneProblem({ secure: false, mediaDevices: true, worklet: true })).toContain('secure address');
    expect(microphoneProblem({ secure: true, mediaDevices: true, worklet: false })).toBe(
      'This browser cannot record audio.',
    );
    expect(microphoneProblem({ secure: true, mediaDevices: true, worklet: true })).toBeUndefined();
    expect(microphoneError({ name: 'NotAllowedError' })).toContain('blocked');
    expect(microphoneError({ name: 'NotFoundError' })).toBe('No microphone was found.');
    expect(microphoneError(new Error('?'))).toBe('Could not start the microphone.');
  });

  it('formats the elapsed time', () => {
    expect(formatDuration(0)).toBe('0:00');
    expect(formatDuration(42_900)).toBe('0:42');
    expect(formatDuration(600_000)).toBe('10:00');
  });

  it('puts the words in at the cursor, spaced from the words around it', () => {
    expect(insertDictation('', 0, 0, 'Hello there')).toEqual({ value: 'Hello there', caret: 11 });
    expect(insertDictation('Buy milk', 8, 8, 'and eggs')).toEqual({ value: 'Buy milk and eggs', caret: 17 });
    expect(insertDictation('Buy milk ', 9, 9, 'and eggs')).toEqual({ value: 'Buy milk and eggs', caret: 17 });
    expect(insertDictation('Buy eggs', 4, 4, 'milk and')).toEqual({ value: 'Buy milk and eggs', caret: 12 });
    expect(insertDictation('Buy bread today', 4, 9, 'milk')).toEqual({ value: 'Buy milk today', caret: 8 });
    expect(insertDictation('Buy milk', null, null, 'and eggs')).toEqual({ value: 'Buy milk and eggs', caret: 17 });
    expect(insertDictation('Buy milk', 99, 99, 'and eggs')).toEqual({ value: 'Buy milk and eggs', caret: 17 });
  });

  it('adds no space between Chinese words', () => {
    expect(insertDictation('买牛奶', 3, 3, '和鸡蛋')).toEqual({ value: '买牛奶和鸡蛋', caret: 6 });
    expect(insertDictation('Buy 牛奶', 4, 4, 'some')).toEqual({ value: 'Buy some 牛奶', caret: 8 });
    expect(insertDictation('好的。', 3, 3, 'OK')).toEqual({ value: '好的。OK', caret: 5 });
  });

  it('splits partial text where it may still change', () => {
    expect(partialParts('Buy milk', 4)).toEqual({ stable: 'Buy ', unstable: 'milk' });
    expect(partialParts('Buy', 9)).toEqual({ stable: 'Buy', unstable: '' });
    expect(partialParts('Buy', -1)).toEqual({ stable: '', unstable: 'Buy' });
  });
});

// ── The composer ──

/** services.state with speech input on a local speech service, or (without stt) on nothing. */
const services = (stt: boolean, problem = false) => ({
  t: 'services.state',
  services: [
    {
      id: 's-1',
      preset: 'local-stt',
      baseUrl: 'http://host.docker.internal:8000/v1',
      can: ['stt'],
      ...(problem ? { problem: 'signed-out' } : {}),
    },
  ],
  uses: stt ? { stt: { service: 's-1', model: 'whisper-large-v3' } } : {},
});

function renderWith(node: ReactNode, patch: Partial<AppState> = {}) {
  const session = new Session(fakeTransport().transport);
  session.store.set(state => ({ ...state, link: 'open', ...patch }));
  return renderToStaticMarkup(<AppContext value={{ session }}>{node}</AppContext>);
}

async function openSession() {
  const { transport, sockets } = fakeTransport({ retryMs: 5 });
  const session = new Session(transport);
  session.start();
  await settle();
  const socket = sockets[0]! as FakeSocket;
  socket.open();
  socket.receive({ t: 'chat.reset', items: [], more: false, turn: turnOf('idle') });
  const last = () => socket.sent.at(-1) as { t: string; requestId: string };
  return { session, socket, last };
}

const composer = (session: Session) =>
  renderToStaticMarkup(
    <AppContext value={{ session }}>
      <Composer
        compact={false}
        dropRef={{ current: null }}
        onOpenBrowser={() => {}}
        reply={undefined}
        onConsumeReply={() => {}}
      />
    </AppContext>,
  );

/** The button tag holding this label has the disabled attribute (not a Tailwind disabled: class). */
const disabled = (html: string, label: string) =>
  (html.match(/<button[^>]*>/g) ?? []).some(tag => tag.includes(`aria-label="${label}"`) && / disabled=""/.test(tag));

describe("the composer's microphone", () => {
  it('dictates once speech input has a working model, and points to Settings → AI services until then', async () => {
    const { session, socket } = await openSession();
    const before = composer(session);
    expect(before).toContain('aria-label="Dictation needs a speech input model in Settings → AI services"');
    expect(before).toContain('opacity-60');
    socket.receive(services(true));
    expect(session.store.get().services.state?.uses.stt?.model).toBe('whisper-large-v3');
    const after = composer(session);
    expect(after).toContain('aria-label="Dictate a message"');
    expect(disabled(after, 'Dictate a message')).toBe(false);
    socket.receive(services(false));
    expect(composer(session)).toContain('Settings → AI services');
    // A service that cannot be used now (ChatGPT signed out) does not listen either.
    socket.receive(services(true, true));
    expect(composer(session)).toContain('Settings → AI services');
  });

  it('is not pressable while nothing can be sent', () => {
    const html = renderToStaticMarkup(<MicButton available disabled onClick={() => {}} />);
    expect(disabled(html, 'Dictate a message')).toBe(true);
  });
});

describe('the recording bar', () => {
  const bar = (state: DictationState, elapsed = 0, partial?: { text: string; stable: number }) =>
    renderToStaticMarkup(
      <DictationBar
        state={state}
        elapsed={elapsed}
        stream={null}
        partial={partial}
        onCancel={() => {}}
        onStop={() => {}}
      />,
    );

  it('takes the place of the field while starting, recording and finishing', () => {
    expect(dictating({ phase: 'starting' })).toBe(true);
    expect(dictating({ phase: 'recording' })).toBe(true);
    expect(dictating({ phase: 'transcribing' })).toBe(true);
    expect(dictating({ phase: 'idle' })).toBe(false);
  });

  it('says Starting… first, then shows the time and the level with cancel and stop, and no send', () => {
    expect(bar({ phase: 'starting' })).toContain('Starting…');
    const html = bar({ phase: 'recording' }, 10_000);
    expect(html).toContain('aria-label="Listening for dictation"');
    expect(html).toContain('0:10');
    expect(html).toContain('<canvas');
    expect(html).toContain('aria-label="Cancel recording"');
    expect(html).not.toContain('aria-label="Send"');
    expect(disabled(html, 'Stop recording')).toBe(false);
  });

  it('shows the words heard so far, the part that may still change muted', () => {
    const html = bar({ phase: 'recording' }, 3000, { text: 'Buy milk and', stable: 9 });
    expect(html).toContain('data-partial');
    expect(html).toContain('Buy milk <span class="text-muted-foreground">and</span>');
    // The level stays beside the words.
    expect(html).toContain('<canvas');
  });

  it('holds still while finishing: Stop spins and cannot be pressed, Cancel still can', () => {
    const html = bar({ phase: 'transcribing' }, 16_000, { text: 'Buy milk', stable: 8 });
    expect(html).toContain('aria-label="Finishing dictation"');
    expect(html).toContain('Buy milk');
    expect(disabled(html, 'Stop recording')).toBe(true);
    expect(disabled(html, 'Cancel recording')).toBe(false);
  });
});

// ── Try it ──

describe('Try it', () => {
  const tryIt = (props: Partial<TryItState>) => {
    const state: TryItState = {
      status: undefined,
      busy: false,
      recording: false,
      partial: undefined,
      outcome: undefined,
      onStart: () => {},
      onStop: () => {},
      ...props,
    };
    return renderWith(
      <>
        <TryItButton state={state} />
        <TryItResult state={state} />
      </>,
    );
  };

  it('shows the live text with Stop, then the final text and how soon it came, or why it failed', () => {
    expect(tryIt({})).toContain('>Try it<');
    const live = tryIt({ busy: true, recording: true, partial: { text: 'Testing one', stable: 8 } });
    expect(live).toContain('Testing <span class="text-muted-foreground">one</span>');
    expect(live).toContain('>Stop<');
    const done = tryIt({ outcome: { result: { text: 'Testing one two', durationMs: 4980, finalMs: 640 } } });
    expect(done).toContain('Testing one two');
    expect(done).toContain('5.0 s of audio; the final text came 0.6 s after you stopped.');
    expect(tryIt({ outcome: { problem: sttErrorText('network') } })).toContain('Could not reach the speech-to-text');
  });
});
