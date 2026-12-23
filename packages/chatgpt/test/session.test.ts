import { describe, expect, it } from 'vitest';
import { codexBackend } from '../src/backend.ts';
import { ChatGptSession, REFRESH_MARGIN_MS } from '../src/session.ts';
import { fakeFetch, json, MemoryStore, tokens } from './helpers.ts';

const session = (store: MemoryStore, fetcher: typeof fetch, now = 0) =>
  new ChatGptSession({ backend: codexBackend, store, fetch: fetcher, now: () => now });

describe('ChatGptSession', () => {
  it('shows the account without a token', () => {
    const store = new MemoryStore(tokens());
    expect(session(store, fetch).account()).toEqual({
      accountId: 'acct-1',
      email: 'user@example.com',
      planType: 'plus',
    });
    expect(session(new MemoryStore(), fetch).account()).toBeUndefined();
  });

  it('uses the saved token while it has time left', async () => {
    const fake = fakeFetch(() => json(500, {}));
    const store = new MemoryStore(tokens({ expiresAt: REFRESH_MARGIN_MS + 1 }));
    await expect(session(store, fake.fetch).credentials()).resolves.toEqual({
      accessToken: 'access-1',
      accountId: 'acct-1',
    });
    expect(fake.calls).toHaveLength(0);
  });

  it('refreshes once for requests that find it old, and saves the new tokens', async () => {
    const fake = fakeFetch(() => json(200, { access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 }));
    const store = new MemoryStore(tokens({ expiresAt: 1000 }));
    const account = session(store, fake.fetch);
    const both = await Promise.all([account.credentials(), account.credentials()]);
    expect(both.map(c => c.accessToken)).toEqual(['access-2', 'access-2']);
    expect(fake.calls).toHaveLength(1);
    expect(store.value).toMatchObject({ accessToken: 'access-2', refreshToken: 'refresh-2', planType: 'plus' });
  });

  it('refreshes when forced', async () => {
    const fake = fakeFetch(() => json(200, { access_token: 'access-2', expires_in: 3600 }));
    const store = new MemoryStore(tokens());
    await expect(session(store, fake.fetch).credentials(true)).resolves.toMatchObject({ accessToken: 'access-2' });
    expect(store.value?.refreshToken).toBe('refresh-1');
  });

  it('signs out when the refresh is refused, and keeps the tokens when OpenAI is unreachable', async () => {
    const refused = new MemoryStore(tokens({ expiresAt: 0 }));
    const lines: string[] = [];
    const account = new ChatGptSession({
      backend: codexBackend,
      store: refused,
      fetch: fakeFetch(() => json(400, { error: 'invalid_grant' })).fetch,
      now: () => 0,
      log: line => lines.push(line),
    });
    await expect(account.credentials()).rejects.toMatchObject({ code: 'expired' });
    expect(refused.value).toBeUndefined();
    expect(lines.join()).toContain('sign in again');
    expect(lines.join()).not.toContain('refresh-1');

    const offline = new MemoryStore(tokens({ expiresAt: 0 }));
    const unreachable = fakeFetch(() => {
      throw new TypeError('fetch failed');
    });
    await expect(session(offline, unreachable.fetch).credentials()).rejects.toMatchObject({ code: 'network' });
    expect(offline.value).toBeDefined();
  });

  it('keeps the tokens when OpenAI is busy or failing', async () => {
    for (const status of [403, 408, 429, 500, 503]) {
      const store = new MemoryStore(tokens({ expiresAt: 0 }));
      const busy = fakeFetch(() => json(status, { error: 'try_later' }));
      await expect(session(store, busy.fetch).credentials()).rejects.toMatchObject({ code: 'network' });
      expect(store.value).toBeDefined();
    }
  });

  it('does not bring back tokens signed out during a refresh', async () => {
    let answer!: (response: Response) => void;
    const fake = fakeFetch(() => new Promise<Response>(resolve => (answer = resolve)));
    const store = new MemoryStore(tokens({ expiresAt: 0 }));
    const account = session(store, fake.fetch);
    const pending = account.credentials();
    await new Promise(resolve => setTimeout(resolve, 0));
    account.signOut();
    answer(json(200, { access_token: 'late', expires_in: 3600 }));
    await pending;
    expect(store.value).toBeUndefined();
  });

  it('is expired when signed out', async () => {
    await expect(session(new MemoryStore(), fetch).credentials()).rejects.toMatchObject({ code: 'expired' });
  });
});
