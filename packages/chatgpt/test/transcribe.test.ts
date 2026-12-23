// Dictation on the account against a fake backend: the WAV as multipart field `file` with the account's headers, one
// refresh on a refused token, no redirect followed, only `text` read, and failures that carry a status and the
// backend's code but never its text.
import { describe, expect, it, vi } from 'vitest';
import { ChatGptAuthError } from '../src/auth/tokens.ts';
import { codexBackend } from '../src/backend.ts';
import { ChatGptSession } from '../src/session.ts';
import { ChatGptTranscribeError, MAX_TRANSCRIBE_ANSWER_BYTES, transcribe } from '../src/transcribe.ts';
import { idToken, json, MemoryStore, tokens } from './helpers.ts';

const TRANSCRIBE = 'https://chatgpt.com/backend-api/transcribe';
const WAV = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(40), Buffer.alloc(64, 7)]);

interface Call {
  url: string;
  headers: Headers;
  redirect: RequestRedirect | undefined;
  form: FormData | undefined;
}

/** A fake fetch whose transcribe answers come from `handler`; the token endpoint answers a refresh. */
function backend(handler: (index: number) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('https://auth.openai.com/'))
      return json(200, { access_token: 'access-2', refresh_token: 'refresh-2', id_token: idToken(), expires_in: 3600 });
    calls.push({
      url,
      headers: new Headers(init?.headers),
      redirect: init?.redirect,
      form: init?.body instanceof FormData ? init.body : undefined,
    });
    return handler(calls.length - 1);
  }) as typeof fetch;
  const store = new MemoryStore(tokens());
  const session = new ChatGptSession({ backend: codexBackend, store, fetch: fetcher, now: () => 0 });
  return { session, calls, store };
}

const failure = async (promise: Promise<unknown>) => {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(ChatGptTranscribeError);
  return error as ChatGptTranscribeError;
};

describe('transcribe', () => {
  it('posts the WAV as the account and reads only the text', async () => {
    const { session, calls } = backend(() =>
      json(200, { text: '  hello there ', asset_pointer: 'file-service://x', asset_ttl: '30d', asset_format: 'wav' }),
    );
    expect(await transcribe(session, WAV, { language: 'zh-CN' })).toBe('hello there');
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.url).toBe(TRANSCRIBE);
    expect(call?.headers.get('authorization')).toBe('Bearer access-1');
    expect(call?.headers.get('chatgpt-account-id')).toBe('acct-1');
    expect(call?.headers.get('originator')).toBe('mose');
    expect(call?.redirect).toBe('manual');
    const file = call?.form?.get('file') as File;
    expect(file.name).toBe('audio.wav');
    expect(file.type).toBe('audio/wav');
    expect(Buffer.from(await file.arrayBuffer())).toEqual(WAV);
    expect(call?.form?.get('language')).toBe('zh');
  });

  it('sends no language when there is none or it is not a language tag', async () => {
    const { session, calls } = backend(() => json(200, { text: 'hi' }));
    await transcribe(session, WAV);
    await transcribe(session, WAV, { language: '*' });
    expect(calls.map(call => call.form?.has('language'))).toEqual([false, false]);
  });

  it('gives back an empty string for a transcript without words', async () => {
    const { session } = backend(() => json(200, { text: ' ' }));
    expect(await transcribe(session, WAV)).toBe('');
  });

  it('refreshes the token once when the backend refuses it', async () => {
    const { session, calls, store } = backend(index =>
      index === 0 ? json(401, { detail: 'expired' }) : json(200, { text: 'again' }),
    );
    expect(await transcribe(session, WAV)).toBe('again');
    expect(calls.map(call => call.headers.get('authorization'))).toEqual(['Bearer access-1', 'Bearer access-2']);
    expect(store.value?.accessToken).toBe('access-2');
    // The second upload carries the same file.
    expect(Buffer.from(await (calls[1]!.form!.get('file') as File).arrayBuffer())).toEqual(WAV);
  });

  it('fails with the status and the backend’s code, never its text', async () => {
    const cases: [() => Response, number, string][] = [
      [() => json(401, { detail: 'secret text' }), 401, ''],
      [() => json(429, { error: { type: 'usage_limit_reached', message: 'secret text' } }), 429, 'usage_limit_reached'],
      [() => json(413, { detail: { code: 'file_too_large', message: 'secret text' } }), 413, 'file_too_large'],
      [() => new Response('secret text', { status: 500 }), 500, ''],
      [() => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/' } }), 302, ''],
    ];
    for (const [answer, status, code] of cases) {
      const { session } = backend(answer);
      const error = await failure(transcribe(session, WAV));
      expect([error.status, error.code]).toEqual([status, code]);
      expect(error.message).not.toMatch(/secret|access-/);
    }
  });

  it('calls a 200 without text a bad answer, and reads at most MAX_TRANSCRIBE_ANSWER_BYTES', async () => {
    const odd = await failure(transcribe(backend(() => json(200, { words: [] })).session, WAV));
    expect([odd.status, odd.code]).toEqual([200, 'bad-answer']);
    const huge = JSON.stringify({ text: 'x'.repeat(MAX_TRANSCRIBE_ANSWER_BYTES) });
    const big = await failure(transcribe(backend(() => new Response(huge, { status: 200 })).session, WAV));
    expect(big.code).toBe('bad-answer');
  });

  it('says network when the backend cannot be reached, and rethrows a stop', async () => {
    const unreachable = backend(() => {
      throw new TypeError('fetch failed');
    });
    const error = await failure(transcribe(unreachable.session, WAV));
    expect([error.status, error.code]).toEqual([0, 'network']);

    const stop = new AbortController();
    const hanging = backend(
      () =>
        new Promise<Response>((_resolve, reject) =>
          stop.signal.addEventListener('abort', () => reject(new DOMException('stopped', 'AbortError'))),
        ),
    );
    const pending = transcribe(hanging.session, WAV, { signal: stop.signal });
    await vi.waitFor(() => expect(hanging.calls).toHaveLength(1));
    stop.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('throws ChatGptAuthError when signed out, and unsupported on a backend without transcribeUrl', async () => {
    const { session, store, calls } = backend(() => json(200, { text: 'never' }));
    store.value = undefined;
    await expect(transcribe(session, WAV)).rejects.toBeInstanceOf(ChatGptAuthError);
    expect(calls).toHaveLength(0);
    const { transcribeUrl: _, ...rest } = codexBackend;
    const bare = new ChatGptSession({ backend: rest, store: new MemoryStore(tokens()), fetch: fetch, now: () => 0 });
    const error = await failure(transcribe(bare, WAV));
    expect([error.status, error.code]).toEqual([0, 'unsupported']);
  });

  it('uses the fetch it is given over the session’s', async () => {
    const { session, calls } = backend(() => json(200, { text: 'session' }));
    const own = (async () => json(200, { text: 'own' })) as unknown as typeof fetch;
    expect(await transcribe(session, WAV, { fetch: own, originator: 'tests' })).toBe('own');
    expect(calls).toHaveLength(0);
  });
});
