// Dictation's run (lib/voice/dictation-controller.ts, what useDictation wraps) with a fake microphone and a fake /voice
// socket: the stop at the audio budget, cancel and unmount at any point, a host error while recording, stop and start.
import { STT_MAX_MS } from '@mose/protocol';
import { describe, expect, it } from 'vitest';
import type { MicCapture } from '@/lib/voice/capture.ts';
import { Dictation, type DictationProblem, type DictationResult } from '@/lib/voice/dictation-controller.ts';
import { MAX_AUDIO_MS, pcmBytesFor, Utterance, type VoiceSocketLike } from '@/lib/voice/utterance.ts';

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
  receive(frame: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  /** The audio bytes sent, and the text frames' kinds. */
  audioBytes = () => this.sent.reduce((sum, data) => sum + (typeof data === 'string' ? 0 : data.byteLength), 0);
  kinds = () => this.sent.filter(data => typeof data === 'string').map(data => JSON.parse(data as string).t as string);
}

/** A microphone the test feeds: chunk() is ~100 ms of audio; stop() posts `tail` first, as the worklet's flush does. */
class FakeMic implements MicCapture {
  readonly stream = { id: 'mic' } as unknown as MediaStream;
  closed = false;
  stops = 0;
  tail = 0;
  constructor(readonly onChunk: (pcm: ArrayBuffer) => void) {}
  chunk(bytes = 3200) {
    if (!this.closed) this.onChunk(new ArrayBuffer(bytes));
  }
  async stop() {
    this.stops++;
    if (this.tail) this.chunk(this.tail);
    this.closed = true;
  }
  close() {
    this.closed = true;
  }
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

function setUp(options: { maxMs?: number; microphone?: 'granted' | 'refused' | 'later' } = {}) {
  const sockets: FakeVoiceSocket[] = [];
  const mics: FakeMic[] = [];
  const texts: DictationResult[] = [];
  const problems: DictationProblem[] = [];
  let grant: (() => void) | undefined;
  const dictation = new Dictation(
    { onText: result => texts.push(result), onFail: problem => problems.push(problem) },
    {
      ...(options.maxMs ? { maxMs: options.maxMs } : {}),
      parts: {
        microphoneProblem: () => undefined,
        now: () => 0,
        openUtterance: utteranceOptions => {
          const socket = new FakeVoiceSocket();
          sockets.push(socket);
          return new Utterance({ ...utteranceOptions, openSocket: () => socket });
        },
        startCapture: onChunk => {
          if (options.microphone === 'refused')
            return Promise.reject(Object.assign(new Error('no'), { name: 'NotAllowedError' }));
          const mic = new FakeMic(onChunk);
          mics.push(mic);
          if (options.microphone !== 'later') return Promise.resolve(mic);
          return new Promise(resolve => {
            grant = () => resolve(mic);
          });
        },
      },
    },
  );
  const phase = () => dictation.getView().state.phase;
  /** Starts with the microphone granted and the host ready. */
  const record = async (partials = false) => {
    await dictation.start();
    const socket = sockets.at(-1)!;
    socket.open();
    socket.receive({ t: 'stt.ready', partials });
    await tick();
    return { socket, mic: mics.at(-1)! };
  };
  return { dictation, sockets, mics, texts, problems, phase, record, grant: () => grant?.() };
}

describe('a dictation run', () => {
  it('records, stops, sends the end after the last audio and hands over the transcript', async () => {
    const { dictation, texts, phase, record } = setUp();
    const { socket, mic } = await record(true);
    expect(phase()).toBe('recording');
    expect(dictation.getView().stream).toBe(mic.stream);
    expect(dictation.getView().partials).toBe(true);
    mic.chunk();
    mic.chunk();
    expect(dictation.getView().elapsed).toBe(200);
    socket.receive({ t: 'stt.partial', text: 'Buy milk', stable: 4 });
    expect(dictation.getView().partial).toEqual({ text: 'Buy milk', stable: 4 });
    mic.tail = 1600;
    await dictation.stop();
    expect(phase()).toBe('transcribing');
    expect(dictation.getView().stream).toBeNull();
    expect(socket.audioBytes()).toBe(8000);
    expect(socket.kinds()).toEqual(['stt.start', 'stt.end']);
    expect(socket.sent.at(-1)).toBe(JSON.stringify({ t: 'stt.end' }));
    socket.receive({ t: 'stt.final', text: 'Buy milk', durationMs: 250 });
    await tick();
    expect(texts).toEqual([{ text: 'Buy milk', durationMs: 250, finalMs: 0 }]);
    expect(phase()).toBe('idle');
  });

  it('stops by itself once the audio sent reaches the budget, the flush included, never past it', async () => {
    const { mics, phase, record } = setUp({ maxMs: 1000 });
    const { socket, mic } = await record();
    for (let index = 0; index < 9; index++) mic.chunk();
    expect(phase()).toBe('recording');
    // The tenth chunk fills the second: the recording stops, and the worklet's last audio is cut off.
    mic.tail = 3200;
    mic.chunk();
    await tick();
    expect(mics[0]!.stops).toBe(1);
    expect(phase()).toBe('transcribing');
    expect(socket.audioBytes()).toBe(pcmBytesFor(1000));
    expect(socket.kinds()).toEqual(['stt.start', 'stt.end']);
    // A chunk cut in two at the budget.
    const partial = setUp({ maxMs: 150 });
    const run = await partial.record();
    run.mic.chunk();
    run.mic.chunk();
    await tick();
    expect(run.socket.audioBytes()).toBe(4800);
    expect(partial.phase()).toBe('transcribing');
  });

  it('keeps a second under the host limit by default', async () => {
    expect(MAX_AUDIO_MS).toBe(STT_MAX_MS - 1000);
    const { record } = setUp({ maxMs: STT_MAX_MS * 2 });
    const { socket, mic } = await record();
    for (let index = 0; index < STT_MAX_MS / 100 + 50; index++) mic.chunk();
    await tick();
    expect(socket.audioBytes()).toBe(pcmBytesFor(STT_MAX_MS - 1000));
    expect(socket.kinds()).toEqual(['stt.start', 'stt.end']);
  });

  it('stops the microphone and says why at once when the host fails while recording', async () => {
    const { problems, phase, record } = setUp();
    const { socket, mic } = await record();
    mic.chunk();
    socket.receive({ t: 'stt.error', code: 'invalid-key' });
    await tick();
    expect(problems).toEqual([{ kind: 'transcribe', code: 'invalid-key' }]);
    expect(phase()).toBe('idle');
    expect(mic.closed).toBe(true);
    expect(socket.closed).toBe(true);
    expect(socket.kinds()).toEqual(['stt.start']);
  });

  it('fails a refused microphone and closes the socket it opened', async () => {
    const { dictation, sockets, problems, phase } = setUp({ microphone: 'refused' });
    await dictation.start();
    expect(problems).toEqual([{ kind: 'microphone', reason: expect.stringContaining('blocked') }]);
    expect(phase()).toBe('idle');
    expect(sockets[0]!.closed).toBe(true);
  });

  it('cancels while the microphone is still starting: the late microphone is let go, nothing is said', async () => {
    const { dictation, sockets, mics, texts, problems, phase, grant } = setUp({ microphone: 'later' });
    const started = dictation.start();
    expect(phase()).toBe('starting');
    dictation.cancel();
    expect(phase()).toBe('idle');
    expect(sockets[0]!.closed).toBe(true);
    grant();
    await started;
    expect(mics[0]!.closed).toBe(true);
    expect(phase()).toBe('idle');
    expect(texts).toEqual([]);
    expect(problems).toEqual([]);
  });

  it('drops the run when the component goes away while recording, and hands nothing over after', async () => {
    const { dictation, texts, problems, phase, record } = setUp();
    const { socket, mic } = await record();
    mic.chunk();
    dictation.cancel();
    expect(mic.closed).toBe(true);
    expect(socket.closed).toBe(true);
    expect(socket.kinds()).toEqual(['stt.start']);
    socket.receive({ t: 'stt.final', text: 'late', durationMs: 1 });
    await tick();
    expect(texts).toEqual([]);
    expect(problems).toEqual([]);
    expect(phase()).toBe('idle');
  });

  it('starts once at a time, stops once, and a new run after a cancel is not touched by the old one', async () => {
    const { dictation, sockets, phase, record } = setUp();
    const first = await record();
    await dictation.start();
    expect(sockets.length).toBe(1);
    // A stop whose flush is still going when the user cancels and starts again.
    let release!: () => void;
    first.mic.stop = () =>
      new Promise<void>(resolve => {
        release = resolve;
      });
    const stopping = dictation.stop();
    void dictation.stop();
    dictation.cancel();
    const second = await record();
    expect(phase()).toBe('recording');
    release();
    await stopping;
    // The old stop finishing changes nothing for the new run.
    expect(phase()).toBe('recording');
    expect(dictation.getView().stream).toBe(second.mic.stream);
    expect(first.socket.kinds()).toEqual(['stt.start']);
    expect(second.socket.kinds()).toEqual(['stt.start']);
  });
});
