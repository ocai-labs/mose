// The batch speech-to-text adapter without a real service: the WAV it uploads, the multipart fields, a key only in
// the Authorization header and only when there is one, no redirect followed, each refusal's code, and never the
// service's own text in a log.
import type { SttErrorCode } from '@mose/protocol';
import { describe, expect, it } from 'vitest';
import { sttAdapter } from '../../src/voice/adapter.ts';
import { BatchAdapter, MAX_ANSWER_BYTES, wavHeader } from '../../src/voice/batch.ts';
import { SttError, type SttService, upstreamCode } from '../../src/voice/stt.ts';

const KEY = 'sk-test-0123456789abcdef';
const signal = () => new AbortController().signal;
const codeOf = (error: unknown) => (error instanceof SttError ? error.code : String(error));

describe('the WAV header', () => {
  it('is 44 bytes of RIFF/WAVE for 16 kHz mono s16le', () => {
    const header = wavHeader(32_000);
    expect(header.length).toBe(44);
    expect(header.toString('latin1', 0, 4)).toBe('RIFF');
    expect(header.readUInt32LE(4)).toBe(36 + 32_000);
    expect(header.toString('latin1', 8, 16)).toBe('WAVEfmt ');
    expect(header.readUInt32LE(16)).toBe(16);
    expect(header.readUInt16LE(20)).toBe(1);
    expect(header.readUInt16LE(22)).toBe(1);
    expect(header.readUInt32LE(24)).toBe(16_000);
    expect(header.readUInt32LE(28)).toBe(32_000);
    expect(header.readUInt16LE(32)).toBe(2);
    expect(header.readUInt16LE(34)).toBe(16);
    expect(header.toString('latin1', 36, 40)).toBe('data');
    expect(header.readUInt32LE(40)).toBe(32_000);
  });
});

describe('the batch adapter', () => {
  interface Call {
    url: string;
    headers: Record<string, string>;
    redirect: RequestRedirect | undefined;
    form: FormData;
  }

  function service(status: number, body: unknown, { withoutKey = false } = {}) {
    const calls: Call[] = [];
    const logs: string[] = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      calls.push({
        url,
        headers: init.headers as Record<string, string>,
        redirect: init.redirect,
        form: init.body as FormData,
      });
      return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
    }) as unknown as typeof fetch;
    const stt: SttService = {
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-transcribe',
      ...(withoutKey ? {} : { apiKey: KEY }),
    };
    const adapter = new BatchAdapter(stt, { fetch: fetcher, log: line => logs.push(line) });
    return { adapter, calls, logs };
  }

  it('uploads the utterance as a WAV with the model, and gives back the text', async () => {
    const { adapter, calls } = service(200, { text: '  hello there ' });
    expect(adapter.partials).toBe(false);
    const session = adapter.open({ language: 'zh-CN', hint: 'Mose', signal: signal() });
    session.push(Buffer.alloc(320, 1));
    session.push(Buffer.alloc(320, 2));
    expect(await session.finish()).toBe('hello there');
    const [call] = calls;
    expect(call?.url).toBe('https://api.openai.com/v1/audio/transcriptions');
    expect(call?.headers).toEqual({ authorization: `Bearer ${KEY}` });
    expect(call?.redirect).toBe('manual');
    expect(call?.form.get('model')).toBe('gpt-transcribe');
    expect(call?.form.get('response_format')).toBe('json');
    expect(call?.form.get('language')).toBe('zh');
    expect(call?.form.get('prompt')).toBe('Mose');
    const file = call?.form.get('file') as File;
    expect(file.type).toBe('audio/wav');
    const wav = Buffer.from(await file.arrayBuffer());
    expect(wav.length).toBe(44 + 640);
    expect(wav.subarray(44)).toEqual(Buffer.concat([Buffer.alloc(320, 1), Buffer.alloc(320, 2)]));
    expect(wav.readUInt32LE(40)).toBe(640);
  });

  it('sends no Authorization header when there is no key', async () => {
    const { adapter, calls } = service(200, { text: 'hi' }, { withoutKey: true });
    const session = adapter.open({ signal: signal() });
    session.push(Buffer.alloc(2));
    await session.finish();
    expect(calls[0]?.headers).toEqual({});
  });

  it('reaches a keyless local service over http, without an Authorization header', async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      calls.push({ url, headers: init.headers as Record<string, string> });
      return new Response(JSON.stringify({ text: 'local' }), { status: 200 });
    }) as unknown as typeof fetch;
    const local: SttService = { baseUrl: 'http://127.0.0.1:8000/v1', model: 'whisper-small' };
    const adapter = sttAdapter(local, { fetch: fetcher, log: () => {} });
    expect(adapter).toBeInstanceOf(BatchAdapter);
    const session = adapter.open({ signal: signal() });
    session.push(Buffer.alloc(2));
    expect(await session.finish()).toBe('local');
    expect(calls).toEqual([{ url: 'http://127.0.0.1:8000/v1/audio/transcriptions', headers: {} }]);
    expect(sttAdapter({ ...local, kind: 'batch' }, { log: () => {} })).toBeInstanceOf(BatchAdapter);
  });

  it('maps each refusal to a code, and logs only the status and the service’s error code', async () => {
    const cases: [number, unknown, SttErrorCode][] = [
      [401, { error: { message: `Incorrect API key provided: ${KEY}`, code: 'invalid_api_key' } }, 'invalid-key'],
      [403, { error: { message: 'secret text' } }, 'key-forbidden'],
      [404, { error: { message: 'secret text', code: 'model_not_found' } }, 'model-unavailable'],
      [413, 'too big', 'too-long'],
      [429, { error: { message: 'secret text', code: 'insufficient_quota' } }, 'quota'],
      [429, { error: { message: 'secret text', type: 'requests' } }, 'rate-limited'],
      [400, { error: { message: 'secret text' } }, 'unreadable'],
      [415, 'secret text', 'unreadable'],
      [504, 'secret text', 'timeout'],
      [302, '', 'upstream'],
      [500, { error: { message: 'secret text', code: 'has spaces and secret text' } }, 'upstream'],
      [401, { error: { code: `gsk_${'a'.repeat(52)}`, type: KEY } }, 'invalid-key'],
    ];
    for (const [status, body, code] of cases) {
      const { adapter, logs } = service(status, body);
      const session = adapter.open({ signal: signal() });
      expect(await session.finish().catch(codeOf)).toBe(code);
      expect(logs.join('\n')).not.toMatch(/secret|Incorrect|sk-/);
      expect(logs[0]).toMatch(new RegExp(`^\\[voice\\] Transcription refused: HTTP ${status}`));
    }
    expect(upstreamCode(429, 'billing_hard_limit_reached')).toBe('quota');
    expect(upstreamCode(402, '')).toBe('quota');
  });

  it('says no-speech for an empty transcript, and network when the service cannot be reached', async () => {
    expect(await service(200, { text: '  ' }).adapter.open({ signal: signal() }).finish().catch(codeOf)).toBe(
      'no-speech',
    );
    const failing = new BatchAdapter(
      { baseUrl: 'https://a.example/v1', model: 'm' },
      {
        fetch: (async () => {
          throw new TypeError('fetch failed');
        }) as unknown as typeof fetch,
        log: () => {},
      },
    );
    expect(await failing.open({ signal: signal() }).finish().catch(codeOf)).toBe('network');
  });

  it('reads at most MAX_ANSWER_BYTES of an answer', async () => {
    const huge = JSON.stringify({ text: 'x'.repeat(MAX_ANSWER_BYTES) });
    expect(await service(200, huge).adapter.open({ signal: signal() }).finish().catch(codeOf)).toBe('upstream');
    const { adapter, logs } = service(
      401,
      `{"error":{"code":"invalid_api_key","pad":"${'x'.repeat(MAX_ANSWER_BYTES)}"}}`,
    );
    expect(await adapter.open({ signal: signal() }).finish().catch(codeOf)).toBe('invalid-key');
    expect(logs).toEqual(['[voice] Transcription refused: HTTP 401']);
  });

  it('stops the upload when aborted', async () => {
    let seen: AbortSignal | undefined;
    const adapter = new BatchAdapter(
      { baseUrl: 'https://a.example/v1', model: 'm' },
      {
        fetch: ((_url: string, init: RequestInit) => {
          seen = init.signal ?? undefined;
          return new Promise((_resolve, reject) =>
            init.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
          );
        }) as unknown as typeof fetch,
        log: () => {},
      },
    );
    const session = adapter.open({ signal: signal() });
    const result = session.finish().catch(codeOf);
    session.abort();
    expect(seen?.aborted).toBe(true);
    expect(await result).toBe('network');
  });
});
