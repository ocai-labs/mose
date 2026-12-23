// Sign-in: argon2id hashes, only token hashes on disk, sliding sessions, the cookie, the Origin and Host checks, the
// session check on /ws and /vnc, setup from this computer only, and the backoff for sign-ins from other machines.
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync } from 'node:fs';
import type http from 'node:http';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Accounts, verifyPassword } from '../../src/server/accounts.ts';
import { type AuthApi, clientAddress, handleApi, setupAllowed } from '../../src/server/auth-http.ts';
import { createHostServer } from '../../src/server/http.ts';
import { LoginBackoff } from '../../src/server/login-backoff.ts';
import { Pages } from '../../src/server/pages.ts';
import { VncBridge } from '../../src/server/vnc.ts';
import type { WebSocketConnection } from '../../src/server/websocket.ts';
import { conversationsHarness } from './helpers/harness.ts';

const dir = () => mkdtempSync(join(tmpdir(), 'mose-auth-'));

describe('accounts', () => {
  it('stores an argon2id hash and only SHA-256 hashes of session tokens', async () => {
    const file = join(dir(), 'account.json');
    const accounts = new Accounts(file);
    const issued = await accounts.create('ada', 'correct horse');
    expect(issued).toBeDefined();
    const text = readFileSync(file, 'utf8');
    expect(text).toContain('$argon2id$v=19$');
    expect(text).not.toContain(issued!.token);
    expect(text).not.toContain('correct horse');
    const saved = JSON.parse(text);
    expect(await verifyPassword('correct horse', saved.passwordHash)).toBe(true);
    expect(await verifyPassword('wrong horse!', saved.passwordHash)).toBe(false);
    expect(accounts.authenticate(issued!.token)?.username).toBe('ada');
    // Made once.
    expect(await accounts.create('other', 'password123')).toBeUndefined();
  });

  it('refuses a wrong password or an unknown user, and accepts the right one', async () => {
    const accounts = new Accounts();
    await accounts.create('ada', 'correct horse');
    expect(await accounts.login('ada', 'wrong horse')).toBeUndefined();
    expect(await accounts.login('nobody', 'correct horse')).toBeUndefined();
    expect(await accounts.login('ada', 'correct horse')).toBeDefined();
  });

  it('slides a used session forward and ends an unused one after 30 days', async () => {
    let now = Date.parse('2026-12-01T00:00:00Z');
    const accounts = new Accounts(undefined, { now: () => new Date(now) });
    const { token } = (await accounts.create('ada', 'correct horse'))!;
    now += 20 * 86_400_000;
    expect(accounts.authenticate(token)).toMatchObject({ refreshed: true });
    // Within the hour: no new write.
    now += 60_000;
    expect(accounts.authenticate(token)).toMatchObject({ refreshed: false });
    now += 29 * 86_400_000;
    expect(accounts.authenticate(token)).toBeDefined();
    now += 31 * 86_400_000;
    expect(accounts.authenticate(token)).toBeUndefined();
  });
});

describe('the HTTP API and sockets', () => {
  let server: http.Server | undefined;
  afterEach(() => server?.close());

  async function start() {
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
    server = createHostServer({ accounts, pages, vnc, webDist: dir(), log: () => {} });
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
      fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: base, ...headers },
        body: JSON.stringify(body),
      });
    return { base, post, accounts, pages };
  }

  it('sets up once, signs in with an HttpOnly SameSite=Strict cookie, and signs out', async () => {
    const { base, post } = await start();
    expect(await (await fetch(`${base}/api/auth/status`)).json()).toEqual({ setup: true, signedIn: false });
    const setup = await post('/api/auth/setup', { username: 'ada', password: 'correct horse' });
    expect(setup.status).toBe(204);
    const cookie = setup.headers.get('set-cookie')!;
    expect(cookie).toMatch(/^mose_session=[\w-]+; Path=\/; Max-Age=2592000; HttpOnly; SameSite=Strict$/);
    const session = cookie.split(';')[0]!;
    expect(await (await fetch(`${base}/api/auth/status`, { headers: { cookie: session } })).json()).toEqual({
      setup: false,
      signedIn: true,
      username: 'ada',
    });
    expect((await post('/api/auth/setup', { username: 'x', password: 'password123' })).status).toBe(409);
    const wrong = await post('/api/auth/login', { username: 'ada', password: 'not the one' });
    expect(wrong.status).toBe(401);
    expect(await wrong.json()).toHaveProperty('error');
    const logout = await post('/api/auth/logout', {}, { cookie: session });
    expect(logout.status).toBe(204);
    expect(logout.headers.get('set-cookie')).toMatch(/Max-Age=0/);
    expect(await (await fetch(`${base}/api/auth/status`, { headers: { cookie: session } })).json()).toMatchObject({
      signedIn: false,
    });
  });

  it('uses the __Host- cookie behind a loopback HTTPS proxy', async () => {
    const { post } = await start();
    const setup = await post(
      '/api/auth/setup',
      { username: 'ada', password: 'correct horse' },
      { 'x-forwarded-proto': 'https', origin: 'https://' },
    );
    // The Origin must be the page's own (https://<host> now).
    expect(setup.status).toBe(403);
    const host = new URL((await start()).base).host;
    const again = await fetch(`http://${host}/api/auth/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-proto': 'https', origin: `https://${host}` },
      body: JSON.stringify({ username: 'ada', password: 'correct horse' }),
    });
    expect(again.status).toBe(204);
    expect(again.headers.get('set-cookie')).toMatch(/^__Host-mose_session=.*; Secure$/);
  });

  it('refuses state changes from another origin, non-JSON bodies, and foreign Host names', async () => {
    const { base, post } = await start();
    expect(
      (
        await post(
          '/api/auth/setup',
          { username: 'ada', password: 'correct horse' },
          { origin: 'https://evil.example' },
        )
      ).status,
    ).toBe(403);
    const form = await fetch(`${base}/api/auth/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base },
      body: 'username=ada&password=correct+horse',
    });
    expect(form.status).toBe(415);
    expect((await post('/api/auth/setup', { username: 'ada', password: 'short' })).status).toBe(400);
    // fetch cannot set Host; a raw request can, as a DNS-rebinding page's browser would.
    const status = await new Promise<number | undefined>(resolve =>
      request(`${base}/api/auth/status`, { headers: { host: 'attacker.example:8787' } }, res =>
        resolve(res.statusCode),
      ).end(),
    );
    expect(status).toBe(403);
  });

  it('opens /ws only with a session and from the page origin, and closes it on sign-out', async () => {
    const { base, post, pages } = await start();
    const ws = base.replace('http', 'ws');
    const opens = (url: string, headers: Record<string, string>) =>
      new Promise<WebSocket | undefined>(resolve => {
        const socket = new WebSocket(url, { headers } as never);
        socket.onopen = () => resolve(socket);
        socket.onerror = () => resolve(undefined);
      });
    expect(await opens(`${ws}/ws`, { origin: base })).toBeUndefined();
    const setup = await post('/api/auth/setup', { username: 'ada', password: 'correct horse' });
    const cookie = setup.headers.get('set-cookie')!.split(';')[0]!;
    expect(await opens(`${ws}/ws`, { origin: 'https://evil.example', cookie })).toBeUndefined();
    expect(await opens(`${ws}/vnc`, { origin: 'https://evil.example', cookie })).toBeUndefined();
    const socket = (await opens(`${ws}/ws`, { origin: base, cookie }))!;
    expect(socket).toBeDefined();
    const messages: any[] = [];
    socket.onmessage = event => messages.push(JSON.parse(String(event.data)));
    socket.send(JSON.stringify({ t: 'hello', protocol: 1 }));
    await until(() => messages.length >= 5);
    expect(messages.map(m => m.t)).toEqual(['welcome', 'chat.reset', 'chat.model', 'browser.holder', 'chat.topics']);
    const closed = new Promise<number>(resolve => {
      socket.onclose = event => resolve(event.code);
    });
    await post('/api/auth/logout', {}, { cookie });
    expect(await closed).toBe(4401);
    expect(pages.count).toBe(0);
  });
});

describe('the app (Bearer token)', () => {
  let server: http.Server | undefined;
  afterEach(() => server?.close());

  async function start() {
    const accounts = new Accounts();
    await accounts.create('ada', 'correct horse');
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
    server = createHostServer({ accounts, pages, vnc, webDist: dir(), log: () => {} });
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    // As the app sends it: no Origin, no cookie.
    const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
      fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });
    const signIn = async () => {
      const answer = await post('/api/auth/login', { username: 'ada', password: 'correct horse', client: 'app' });
      expect(answer.status).toBe(200);
      expect(answer.headers.get('set-cookie')).toBeNull();
      return (await answer.json()) as { username: string; token: string; expiresAt: string };
    };
    return { base, post, signIn, accounts };
  }

  const opens = (url: string, headers: Record<string, string>) =>
    new Promise<WebSocket | undefined>(resolve => {
      const socket = new WebSocket(url, { headers } as never);
      socket.onopen = () => resolve(socket);
      socket.onerror = () => resolve(undefined);
    });

  it('gets its token in the answer, not a cookie, and signs requests and sign-out with it', async () => {
    const { base, post, signIn } = await start();
    const { username, token, expiresAt } = await signIn();
    expect(username).toBe('ada');
    expect(token).toMatch(/^[\w-]{32,}$/);
    expect(Date.parse(expiresAt)).toBeGreaterThan(Date.now() + 29 * 86_400_000);
    const bearer = { authorization: `Bearer ${token}` };
    expect(await (await fetch(`${base}/api/auth/status`, { headers: bearer })).json()).toMatchObject({
      signedIn: true,
      username: 'ada',
    });
    // Listed with the browsers in Settings → Devices.
    const sessions = await (await fetch(`${base}/api/auth/sessions`, { headers: bearer })).json();
    expect(sessions.sessions).toHaveLength(2);
    expect(sessions.sessions.filter((s: { current: boolean }) => s.current)).toHaveLength(1);
    const logout = await post('/api/auth/logout', {}, bearer);
    expect(logout.status).toBe(204);
    expect(logout.headers.get('set-cookie')).toBeNull();
    expect(await (await fetch(`${base}/api/auth/status`, { headers: bearer })).json()).toMatchObject({
      signedIn: false,
    });
  });

  it('a page signing in without client still gets the cookie and no token', async () => {
    const { post } = await start();
    const answer = await post('/api/auth/login', { username: 'ada', password: 'correct horse' });
    expect(answer.status).toBe(204);
    expect(answer.headers.get('set-cookie')).toMatch(/^mose_session=/);
    expect(await answer.text()).toBe('');
  });

  it('opens a socket without an Origin only with a Bearer token, never with a cookie alone', async () => {
    const { base, post, signIn } = await start();
    const ws = base.replace('http', 'ws');
    const { token } = await signIn();
    const page = await post('/api/auth/login', { username: 'ada', password: 'correct horse' });
    const cookie = page.headers.get('set-cookie')!.split(';')[0]!;
    // A cookie session needs the page's Origin.
    expect(await opens(`${ws}/ws`, { cookie })).toBeUndefined();
    // A malformed Authorization header is no session, even next to a valid cookie.
    expect(await opens(`${ws}/ws`, { authorization: 'Basic abc', cookie, origin: base })).toBeUndefined();
    // A token from another site's page is still refused by its Origin.
    expect(
      await opens(`${ws}/ws`, { authorization: `Bearer ${token}`, origin: 'https://evil.example' }),
    ).toBeUndefined();
    expect(await opens(`${ws}/ws`, { authorization: 'Bearer not-a-real-token-at-all-0000000000' })).toBeUndefined();
    const socket = (await opens(`${ws}/ws`, { authorization: `Bearer ${token}` }))!;
    expect(socket).toBeDefined();
    const messages: any[] = [];
    socket.onmessage = event => messages.push(JSON.parse(String(event.data)));
    socket.send(JSON.stringify({ t: 'hello', protocol: 1 }));
    await until(() => messages.length >= 1);
    expect(messages[0]).toMatchObject({ t: 'welcome' });
    const closed = new Promise<number>(resolve => {
      socket.onclose = event => resolve(event.code);
    });
    await post('/api/auth/logout', {}, { authorization: `Bearer ${token}` });
    expect(await closed).toBe(4401);
  });
});

async function until(check: () => boolean, ms = 3000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not reached in time');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

describe('requests from another machine (LAN access on)', () => {
  /** A JSON POST as it reaches handleApi, from a socket at `address` naming `host`. */
  async function call(api: AuthApi, path: string, body: unknown, address: string, host = '127.0.0.1:8787') {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
      method: 'POST',
      url: path,
      headers: { 'content-type': 'application/json', host },
      socket: { remoteAddress: address },
    }) as unknown as http.IncomingMessage;
    let status = 0;
    let headers: Record<string, unknown> = {};
    const res = {
      writeHead(code: number, sent: Record<string, unknown>) {
        status = code;
        headers = sent;
      },
      end() {},
    } as unknown as http.ServerResponse;
    await handleApi(api, req, res, path);
    return { status, headers };
  }
  const api = (publishedOn?: string, now = () => 0): AuthApi => ({
    accounts: new Accounts(),
    ...(publishedOn ? { publishedOn } : {}),
    backoff: new LoginBackoff(now),
    signedOut: () => {},
    log: () => {},
  });
  const body = { username: 'ada', password: 'correct horse' };

  it('sets up the account only from this computer, even with a forged Host name', async () => {
    const lan = api();
    expect((await call(lan, '/api/auth/setup', body, '192.168.1.20')).status).toBe(403);
    expect((await call(lan, '/api/auth/setup', body, '192.168.1.20', '192.168.1.5:8787')).status).toBe(403);
    expect((await call(lan, '/api/auth/setup', body, '127.0.0.1', '192.168.1.5:8787')).status).toBe(403);
    expect(lan.accounts.exists()).toBe(false);
    expect((await call(lan, '/api/auth/setup', body, '::ffff:127.0.0.1')).status).toBe(204);
    // In Docker the socket shows the bridge; compose publishes the port on 127.0.0.1 only.
    const docker = api('127.0.0.1');
    expect((await call(docker, '/api/auth/setup', body, '172.17.0.1', '192.168.1.5:8787')).status).toBe(403);
    expect((await call(docker, '/api/auth/setup', body, '172.17.0.1', 'localhost:8787')).status).toBe(204);
    // With the port published on the LAN, or no word of where it is, the bridge may be anyone.
    for (const open of [api('0.0.0.0'), api()]) {
      expect((await call(open, '/api/auth/setup', body, '172.17.0.1', 'localhost:8787')).status).toBe(403);
      expect(open.accounts.exists()).toBe(false);
    }
  });

  it('does not set up the account for someone a proxy on this computer forwards', () => {
    const from = (headers: Record<string, string>, remoteAddress = '127.0.0.1') =>
      ({
        headers: { host: 'localhost:8787', ...headers },
        socket: { remoteAddress },
      }) as unknown as http.IncomingMessage;
    expect(setupAllowed(from({}))).toBe(true);
    expect(setupAllowed(from({ 'x-forwarded-for': '127.0.0.1' }))).toBe(true);
    expect(setupAllowed(from({ 'x-forwarded-for': '127.0.0.1, 203.0.113.9' }))).toBe(false);
    expect(setupAllowed(from({ forwarded: 'for=203.0.113.9' }))).toBe(false);
    expect(setupAllowed(from({ 'x-forwarded-for': '100.64.0.7' }, '172.18.0.3'), '127.0.0.1')).toBe(false);
  });

  it('tells sign-ins through a trusted proxy apart by the address it names, and never exempts them', () => {
    const pub = { url: '', origin: '', host: 'pi.example.ts.net', trustedProxies: new Set(['172.18.0.3']) };
    const who = (remoteAddress: string, forwardedFor?: string, host = 'localhost:8787', publishedOn?: string) =>
      clientAddress(
        {
          headers: { host, ...(forwardedFor ? { 'x-forwarded-for': forwardedFor } : {}) },
          socket: { remoteAddress },
        } as unknown as http.IncomingMessage,
        pub,
        publishedOn,
      );
    expect(who('127.0.0.1')).toBeUndefined();
    expect(who('::ffff:127.0.0.1')).toBeUndefined();
    // A proxy on this computer: its visitor, also when it names none.
    expect(who('127.0.0.1', '203.0.113.9')).toBe('203.0.113.9');
    expect(who('127.0.0.1', 'garbage')).toBe('proxy');
    expect(who('127.0.0.1', undefined, 'pi.example.ts.net')).toBe('proxy');
    // Only the entry the proxy added counts; one the visitor sent does not.
    expect(who('172.18.0.3', '198.51.100.1, 203.0.113.9')).toBe('203.0.113.9');
    expect(who('172.18.0.3')).toBe('172.18.0.3');
    // Not a trusted proxy, or one a LAN device could pose as.
    expect(who('192.168.1.20', '203.0.113.9')).toBe('192.168.1.20');
    expect(who('172.18.0.3', '203.0.113.9', undefined, '0.0.0.0')).toBe('172.18.0.3');
    // One IPv6 network is one visitor.
    expect(who('172.18.0.3', '2001:db8:1:2::5')).toBe('2001:db8:1:2::/64');
    expect(who('172.18.0.3', '2001:db8:1:2:aaaa:bbbb:cccc:1')).toBe('2001:db8:1:2::/64');
    expect(who('172.18.0.3', '2001:db8::9')).toBe('2001:db8:0:0::/64');
  });

  it('makes another machine wait after wrong passwords, never this one, and forgets it after the right one', async () => {
    let now = 0;
    const lan = api(undefined, () => now);
    await lan.accounts.create('ada', 'correct horse');
    const wrong = { username: 'ada', password: 'not the one' };
    for (let i = 0; i < 5; i++) expect((await call(lan, '/api/auth/login', wrong, '192.168.1.20')).status).toBe(401);
    // Even the right password waits.
    const refused = await call(lan, '/api/auth/login', body, '192.168.1.20');
    expect(refused).toMatchObject({ status: 429, headers: { 'retry-after': '1' } });
    // Another address and this computer are not held up.
    expect((await call(lan, '/api/auth/login', wrong, '192.168.1.21')).status).toBe(401);
    for (let i = 0; i < 6; i++) expect((await call(lan, '/api/auth/login', wrong, '127.0.0.1')).status).toBe(401);
    now += 1000;
    expect((await call(lan, '/api/auth/login', wrong, '192.168.1.20')).status).toBe(401);
    expect((await call(lan, '/api/auth/login', body, '192.168.1.20')).headers['retry-after']).toBe('2');
    now += 2000;
    expect((await call(lan, '/api/auth/login', body, '192.168.1.20')).status).toBe(204);
    expect((await call(lan, '/api/auth/login', wrong, '192.168.1.20')).status).toBe(401);
  });

  it('lets one address run one try at a time, and doubles the wait up to five minutes', () => {
    let now = 0;
    const backoff = new LoginBackoff(() => now);
    expect(backoff.take('10.0.0.2')).toBe(0);
    expect(backoff.take('10.0.0.2')).toBeGreaterThan(0);
    backoff.settle('10.0.0.2', 'none');
    const waits: number[] = [];
    for (let i = 0; i < 16; i++) {
      expect(backoff.take('10.0.0.2')).toBe(0);
      backoff.settle('10.0.0.2', 'wrong');
      const wait = backoff.take('10.0.0.2');
      if (wait === 0) backoff.settle('10.0.0.2', 'none');
      waits.push(wait);
      now += wait * 1000;
    }
    expect(waits).toEqual([0, 0, 0, 0, 1, 2, 4, 8, 16, 32, 64, 128, 256, 300, 300, 300]);
  });
});

describe('the VNC bridge', () => {
  afterEach(() => vi.useRealTimers());

  const pipe = () =>
    Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: () => true,
    }) as unknown as ChildProcessWithoutNullStreams;

  /** A socket that records how it was closed and, like the real one, closes once and then reports the close. */
  const socket = () => {
    const closed: number[] = [];
    const ws = {
      bufferedBytes: 0,
      send() {},
      sendBinary: () => true,
      close(code: number) {
        if (closed.length) return;
        closed.push(code);
        ws.onClose?.();
      },
    } as unknown as WebSocketConnection & { onClose?: () => void };
    return { ws, closed };
  };

  it('closes the sockets of a session that has ended within a minute, and stops checking once closed', () => {
    vi.useFakeTimers();
    const active = new Set(['live']);
    const vnc = new VncBridge({ spawn: pipe, sessionActive: id => active.has(id), log: () => {} });
    const live = socket();
    const gone = socket();
    vnc.attach(live.ws, 'live');
    vnc.attach(gone.ws, 'gone');
    vi.advanceTimersByTime(60_000);
    expect(gone.closed).toEqual([4401]);
    expect(live.closed).toEqual([]);

    expect(vi.getTimerCount()).toBe(1);
    vnc.close();
    expect(live.closed).toEqual([1001]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
