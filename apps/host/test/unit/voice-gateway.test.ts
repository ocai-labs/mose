// The gateway speech-to-text adapter against a fake Vercel AI Gateway: the AI SDK's transcription request (base64 WAV
// as JSON to /v4/ai/transcription-model with the model in ai-model-id), the key only to the service's origin and no
// redirect followed, one try, each refusal's code, and never the Gateway's message in a log.
import type { SttErrorCode } from '@mose/protocol';
import { describe, expect, it } from 'vitest';
import { sttAdapter } from '../../src/voice/adapter.ts';
import { GatewaySttAdapter } from '../../src/voice/gateway.ts';
import { SttError, type SttService } from '../../src/voice/stt.ts';

const KEY = 'vck_test_0123456789abcdef';
const signal = () => new AbortController().signal;
const codeOf = (error: unknown) => (error instanceof SttError ? error.code : String(error));
const json = (status: number, body: unknown) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

interface Call {
  url: string;
  headers: Headers;
  redirect: RequestRedirect | undefined;
  body: Record<string, unknown>;
}

const SERVICE: SttService = {
  kind: 'gateway',
  baseUrl: 'https://ai-gateway.vercel.sh/v1',
  model: 'openai/gpt-transcribe',
  apiKey: KEY,
};

function gateway(answer: () => Response | Promise<Response>, service: Partial<SttService> = {}) {
  const calls: Call[] = [];
  const logs: string[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      headers: new Headers(init?.headers),
      redirect: init?.redirect,
      body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
    });
    return answer();
  }) as typeof fetch;
  const adapter = new GatewaySttAdapter({ ...SERVICE, ...service }, { fetch: fetcher, log: line => logs.push(line) });
  return { adapter, calls, logs };
}

describe('the gateway adapter', () => {
  it('is what a gateway service gets', () => {
    expect(sttAdapter(SERVICE, { log: () => {} })).toBeInstanceOf(GatewaySttAdapter);
    expect(sttAdapter(SERVICE, { log: () => {} }).partials).toBe(false);
  });

  it('sends the utterance as a WAV through the AI SDK’s transcription model, and gives back the text', async () => {
    const { adapter, calls } = gateway(() => json(200, { text: '  hello there ', segments: [] }));
    const session = adapter.open({ language: 'zh-CN', hint: 'Mose', signal: signal() });
    session.push(Buffer.alloc(320, 1));
    session.push(Buffer.alloc(320, 2));
    expect(await session.finish()).toBe('hello there');
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.url).toBe('https://ai-gateway.vercel.sh/v4/ai/transcription-model');
    expect(call?.redirect).toBe('manual');
    expect(call?.headers.get('authorization')).toBe(`Bearer ${KEY}`);
    expect(call?.headers.get('ai-model-id')).toBe('openai/gpt-transcribe');
    expect(call?.headers.get('ai-transcription-model-specification-version')).toBe('4');
    expect(call?.body.mediaType).toBe('audio/wav');
    expect(call?.body.providerOptions).toEqual({ openai: { language: 'zh', prompt: 'Mose' } });
    const wav = Buffer.from(String(call?.body.audio), 'base64');
    expect(wav.toString('latin1', 0, 4)).toBe('RIFF');
    expect(wav.readUInt32LE(40)).toBe(640);
    expect(wav.subarray(44)).toEqual(Buffer.concat([Buffer.alloc(320, 1), Buffer.alloc(320, 2)]));
  });

  it('passes no options to a model whose provider’s are not known', async () => {
    const { adapter, calls } = gateway(() => json(200, { text: 'hi' }), { model: 'elevenlabs/scribe-v2' });
    await adapter.open({ language: 'en', signal: signal() }).finish();
    expect(calls[0]?.body.providerOptions ?? {}).toEqual({});
  });

  it('needs a key', () => {
    const { adapter, calls } = gateway(() => json(200, { text: 'never' }), { apiKey: undefined });
    expect(() => adapter.open({ signal: signal() })).toThrow(expect.objectContaining({ code: 'no-key' }));
    expect(calls).toHaveLength(0);
  });

  it('maps each refusal to a code in one try, and logs only the status and a known error type', async () => {
    const refusal = (status: number, type: string) => json(status, { error: { type, message: `secret text ${KEY}` } });
    const cases: [() => Response, SttErrorCode][] = [
      [() => json(200, { text: ' ' }), 'no-speech'],
      [() => json(200, { words: 'secret text' }), 'upstream'],
      [() => refusal(401, 'authentication_error'), 'invalid-key'],
      [() => refusal(403, 'forbidden'), 'key-forbidden'],
      [() => refusal(402, 'invalid_request_error'), 'quota'],
      [() => refusal(429, 'rate_limit_exceeded'), 'rate-limited'],
      [() => refusal(400, 'model_not_found'), 'model-unavailable'],
      [() => refusal(400, 'invalid_request_error'), 'unreadable'],
      [() => refusal(413, 'invalid_request_error'), 'too-long'],
      [() => json(500, 'secret text'), 'upstream'],
      [() => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/' } }), 'upstream'],
    ];
    for (const [answer, code] of cases) {
      const { adapter, calls, logs } = gateway(answer);
      const session = adapter.open({ signal: signal() });
      session.push(Buffer.alloc(2));
      expect(await session.finish().catch(codeOf)).toBe(code);
      expect(calls).toHaveLength(1);
      expect(logs.join('\n')).not.toMatch(/secret|vck_/);
    }
    const { adapter, logs } = gateway(() => refusal(429, 'rate_limit_exceeded'));
    await adapter.open({ signal: signal() }).finish().catch(codeOf);
    expect(logs).toEqual(['[voice] Gateway transcription refused: HTTP 429 (rate_limit_exceeded)']);
  });

  it('says network when the Gateway cannot be reached', async () => {
    const { adapter } = gateway(() => {
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }) });
    });
    expect(await adapter.open({ signal: signal() }).finish().catch(codeOf)).toBe('network');
  });

  it('sends the key only to the service’s own origin', async () => {
    const { adapter, calls } = gateway(() => json(200, { text: 'hi' }), { baseUrl: 'https://gateway.example.com/v1' });
    await adapter.open({ signal: signal() }).finish();
    expect(calls[0]?.url).toBe('https://gateway.example.com/v4/ai/transcription-model');
  });

  it('stops the upload when aborted', async () => {
    let seen: AbortSignal | undefined;
    let sent: () => void = () => {};
    const reached = new Promise<void>(resolve => {
      sent = resolve;
    });
    const fetcher = ((_url: string, init: RequestInit) => {
      seen = init.signal ?? undefined;
      sent();
      return new Promise((_resolve, reject) =>
        init.signal?.addEventListener('abort', () => reject(new DOMException('stopped', 'AbortError'))),
      );
    }) as unknown as typeof fetch;
    const adapter = new GatewaySttAdapter(SERVICE, { fetch: fetcher, log: () => {} });
    const session = adapter.open({ signal: signal() });
    const result = session.finish().catch(codeOf);
    await reached;
    session.abort();
    expect(seen?.aborted).toBe(true);
    expect(await result).toBe('network');
  });
});
