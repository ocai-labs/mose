import { createHash } from 'node:crypto';
import { connect, createServer } from 'node:net';
import { describe, expect, it } from 'vitest';
import { authorizeUrl, codeFromRedirect, createPkce, SignIn } from '../src/auth/sign-in.ts';
import { type ChatGptBackend, codexBackend } from '../src/backend.ts';
import { fakeFetch, idToken, json } from './helpers.ts';

/** A port nothing listens on now. */
const freePort = () =>
  new Promise<number>(resolve => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });

const tokenAnswer = () => json(200, { access_token: 'a', refresh_token: 'r', id_token: idToken(), expires_in: 3600 });

describe('createPkce', () => {
  it('makes a verifier and its S256 challenge', () => {
    const { verifier, challenge } = createPkce();
    expect(verifier).toMatch(/^[\w-]{43,128}$/);
    expect(challenge).toBe(createHash('sha256').update(verifier).digest('base64url'));
  });
});

describe('authorizeUrl', () => {
  it("asks OpenAI's sign-in page for a code, the way Codex does", () => {
    const url = new URL(authorizeUrl(codexBackend, { verifier: 'v', challenge: 'c' }, 's'));
    expect(url.origin + url.pathname).toBe('https://auth.openai.com/oauth/authorize');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: 'code',
      client_id: 'app_EMoamEEZ73f0CkXaXp7hrann',
      redirect_uri: 'http://localhost:1455/auth/callback',
      scope: 'openid profile email offline_access',
      code_challenge: 'c',
      code_challenge_method: 'S256',
      state: 's',
      id_token_add_organizations: 'true',
      codex_cli_simplified_flow: 'true',
      originator: 'mose',
    });
  });
});

describe('codeFromRedirect', () => {
  it('takes the whole address or only its query', () => {
    expect(codeFromRedirect('http://localhost:1455/auth/callback?code=abc&state=s', 's')).toBe('abc');
    expect(codeFromRedirect(' ?code=abc&state=s ', 's')).toBe('abc');
  });

  it('refuses another sign-in, a refusal and an address without a code', () => {
    expect(() => codeFromRedirect('?code=abc&state=other', 's')).toThrowError(/state-mismatch/);
    expect(() => codeFromRedirect('?error=access_denied&state=s', 's')).toThrowError(/denied/);
    expect(() => codeFromRedirect('http://localhost:1455/auth/callback', 's')).toThrowError(/no-code/);
  });
});

describe('SignIn', () => {
  const stateOf = (signIn: SignIn) => new URL(signIn.url).searchParams.get('state')!;

  it('finishes when the browser comes back to the callback', async () => {
    const port = await freePort();
    const backend: ChatGptBackend = { ...codexBackend, callbackPort: port };
    const fake = fakeFetch(tokenAnswer);
    const signIn = await SignIn.start(backend, { fetch: fake.fetch });
    expect(signIn.listening).toBe(true);
    const page = await fetch(`http://127.0.0.1:${port}/auth/callback?code=the-code&state=${stateOf(signIn)}`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('Signed in');
    await expect(signIn.done).resolves.toMatchObject({ accountId: 'acct-1', planType: 'plus' });
    const form = Object.fromEntries(new URLSearchParams(fake.calls[0]?.body));
    expect(form).toMatchObject({
      grant_type: 'authorization_code',
      code: 'the-code',
      redirect_uri: `http://localhost:${port}/auth/callback`,
    });
    expect(form.code_verifier).toMatch(/^[\w-]{43,}$/);
    // The callback port is free again.
    await expect(fetch(`http://127.0.0.1:${port}/auth/callback`)).rejects.toThrow();
  });

  it('answers a request that names no address with 400 and goes on', async () => {
    const port = await freePort();
    const signIn = await SignIn.start(codexBackend, { listenPort: port });
    const answer = await new Promise<string>((resolve, reject) => {
      let text = '';
      const socket = connect(port, '127.0.0.1', () =>
        socket.write('GET // HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'),
      );
      socket
        .on('data', chunk => (text += chunk))
        .on('end', () => resolve(text))
        .on('error', reject);
    });
    expect(answer).toMatch(/^HTTP\/1\.1 400 /);
    expect((await fetch(`http://127.0.0.1:${port}/other`)).status).toBe(404);
    signIn.cancel();
    await signIn.closed;
  });

  it('takes a pasted address when the port is taken', async () => {
    const port = await freePort();
    const holder = createServer().listen(port, '127.0.0.1');
    await new Promise(resolve => holder.once('listening', resolve));
    try {
      const fake = fakeFetch(tokenAnswer);
      const signIn = await SignIn.start({ ...codexBackend, callbackPort: port }, { fetch: fake.fetch });
      expect(signIn.listening).toBe(false);
      await expect(signIn.paste('?code=x&state=wrong')).rejects.toThrowError(/state-mismatch/);
      // A wrong paste does not end it.
      await signIn.paste(`http://localhost:${port}/auth/callback?code=x&state=${stateOf(signIn)}`);
      await expect(signIn.done).resolves.toMatchObject({ accessToken: 'a' });
    } finally {
      holder.close();
    }
  });

  it('ends on a refusal, a cancel or the time limit', async () => {
    const port = await freePort();
    const backend = { ...codexBackend, callbackPort: port };
    const refused = await SignIn.start(backend);
    await expect(refused.paste(`?error=access_denied&state=${stateOf(refused)}`)).rejects.toThrow();
    await expect(refused.done).rejects.toMatchObject({ code: 'denied' });

    const cancelled = await SignIn.start(backend);
    cancelled.cancel();
    await expect(cancelled.done).rejects.toMatchObject({ code: 'cancelled' });

    const slow = await SignIn.start(backend, { timeoutMs: 10 });
    await expect(slow.done).rejects.toMatchObject({ code: 'timeout' });
  });

  it('exchanges the code once when the callback and a paste both arrive', async () => {
    const port = await freePort();
    const fake = fakeFetch(tokenAnswer);
    const signIn = await SignIn.start({ ...codexBackend, callbackPort: port }, { fetch: fake.fetch });
    const address = `?code=x&state=${stateOf(signIn)}`;
    await Promise.all([signIn.paste(address), signIn.paste(address)]);
    expect(fake.calls).toHaveLength(1);
  });
});
