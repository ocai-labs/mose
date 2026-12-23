// The chatgpt speech-to-text adapter against a fake ChatGPT backend: the utterance uploaded as one WAV on the signed-in
// account, not-configured without a sign-in, each failure's code, and never the backend's text in a log.
import { ChatGptSession, type ChatGptTokens, codexBackend, type TokenStore } from '@mose/chatgpt';
import type { SttErrorCode } from '@mose/protocol';
import { describe, expect, it } from 'vitest';
import { sttAdapter } from '../../src/voice/adapter.ts';
import { ChatGptSttAdapter } from '../../src/voice/chatgpt.ts';
import { SttError } from '../../src/voice/stt.ts';

const TRANSCRIBE = 'https://chatgpt.com/backend-api/transcribe';
const signal = () => new AbortController().signal;
const codeOf = (error: unknown) => (error instanceof SttError ? error.code : String(error));
const json = (status: number, body: unknown) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const TOKENS: ChatGptTokens = {
  accessToken: 'access-secret-1',
  refreshToken: 'refresh-secret-1',
  expiresAt: Date.now() + 3_600_000,
  accountId: 'acct-1',
};

interface Call {
  url: string;
  headers: Headers;
  form: FormData;
}

/** A ChatGPT session signed in with TOKENS. */
function signedInSession(): ChatGptSession {
  let saved: ChatGptTokens | undefined = TOKENS;
  return new ChatGptSession({ backend: codexBackend, store: { read: () => saved, write: tokens => (saved = tokens) } });
}

/** A signed-in account (or not) whose uploads `answer` answers; the refresh endpoint refuses. */
function account(answer: () => Response | Promise<Response>, { signedIn = true } = {}) {
  let saved: ChatGptTokens | undefined = signedIn ? TOKENS : undefined;
  const store: TokenStore = { read: () => saved, write: tokens => (saved = tokens) };
  const refuse = (async () => json(400, { error: 'invalid_grant' })) as unknown as typeof fetch;
  const session = new ChatGptSession({ backend: codexBackend, store, fetch: refuse });
  const calls: Call[] = [];
  const logs: string[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), headers: new Headers(init.headers), form: init.body as FormData });
    return answer();
  }) as unknown as typeof fetch;
  const adapter = new ChatGptSttAdapter({ chatgpt: session, fetch: fetcher, log: line => logs.push(line) });
  return { adapter, calls, logs, signOut: () => (saved = undefined) };
}

describe('the chatgpt adapter', () => {
  it('is what a chatgpt service gets', () => {
    const adapter = sttAdapter(
      { kind: 'chatgpt', baseUrl: 'https://chatgpt.com', model: 'chatgpt' },
      { log: () => {} },
    );
    expect(adapter).toBeInstanceOf(ChatGptSttAdapter);
    expect(adapter.partials).toBe(false);
  });

  it('uploads the utterance as one WAV on the signed-in account', async () => {
    const { adapter, calls } = account(() => json(200, { text: ' hello there ', asset_ttl: '30d' }));
    const session = adapter.open({ language: 'en-GB', signal: signal() });
    session.push(Buffer.alloc(320, 1));
    session.push(Buffer.alloc(320, 2));
    expect(await session.finish()).toBe('hello there');
    const [call] = calls;
    expect(call?.url).toBe(TRANSCRIBE);
    expect(call?.headers.get('authorization')).toBe(`Bearer ${TOKENS.accessToken}`);
    expect(call?.headers.get('chatgpt-account-id')).toBe('acct-1');
    expect(call?.form.get('language')).toBe('en');
    const wav = Buffer.from(await (call!.form.get('file') as File).arrayBuffer());
    expect(wav.toString('latin1', 0, 4)).toBe('RIFF');
    expect(wav.readUInt32LE(40)).toBe(640);
    expect(wav.subarray(44)).toEqual(Buffer.concat([Buffer.alloc(320, 1), Buffer.alloc(320, 2)]));
  });

  it('is not configured without a sign-in', () => {
    const { adapter } = account(() => json(200, { text: 'never' }), { signedIn: false });
    expect(() => adapter.open({ signal: signal() })).toThrow(expect.objectContaining({ code: 'not-configured' }));
    const bare = new ChatGptSttAdapter({ log: () => {} });
    expect(() => bare.open({ signal: signal() })).toThrow(expect.objectContaining({ code: 'not-configured' }));
  });

  it('maps each failure to a code, and logs only the status and a known code', async () => {
    const cases: [() => Response, SttErrorCode][] = [
      [() => json(200, { text: '  ' }), 'no-speech'],
      [() => json(200, { words: 'secret text' }), 'upstream'],
      [() => json(401, { detail: 'secret text' }), 'invalid-key'],
      [() => json(403, { detail: 'secret text' }), 'key-forbidden'],
      [() => json(413, { detail: 'secret text' }), 'too-long'],
      [() => json(429, { error: { type: 'usage_limit_reached', message: 'secret text' } }), 'quota'],
      [() => json(429, { detail: 'secret text' }), 'rate-limited'],
      [() => json(400, { error: { code: 'secret text' } }), 'unreadable'],
      [() => json(500, 'secret text'), 'upstream'],
      [() => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/' } }), 'upstream'],
    ];
    for (const [answer, code] of cases) {
      const { adapter, logs } = account(answer);
      const session = adapter.open({ signal: signal() });
      session.push(Buffer.alloc(2));
      expect(await session.finish().catch(codeOf)).toBe(code);
      expect(logs.join('\n')).not.toMatch(/secret/);
    }
    const { adapter, logs } = account(() => json(429, { error: { type: 'usage_limit_reached' } }));
    await adapter.open({ signal: signal() }).finish().catch(codeOf);
    expect(logs).toEqual(['[voice] ChatGPT transcription refused: HTTP 429 (usage_limit_reached)']);
  });

  it('says invalid-key when the sign-in ends, and network when ChatGPT cannot be reached', async () => {
    const ended = account(() => json(200, { text: 'never' }));
    const session = ended.adapter.open({ signal: signal() });
    ended.signOut();
    expect(await session.finish().catch(codeOf)).toBe('invalid-key');
    expect(ended.calls).toHaveLength(0);

    const unreachable = account(() => {
      throw new TypeError('fetch failed');
    });
    expect(await unreachable.adapter.open({ signal: signal() }).finish().catch(codeOf)).toBe('network');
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
    const stoppable = new ChatGptSttAdapter({ chatgpt: signedInSession(), fetch: fetcher, log: () => {} });
    const session = stoppable.open({ signal: signal() });
    const result = session.finish().catch(codeOf);
    await reached;
    session.abort();
    expect(seen?.aborted).toBe(true);
    expect(await result).toBe('network');
  });
});
