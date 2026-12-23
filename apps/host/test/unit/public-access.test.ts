// The page's public HTTPS address (server/public-url.ts): MOSE_PUBLIC_URL, or the one Remote access sets while the host
// runs. Its Host is a name of this machine, its Origin passes, its requests are HTTPS (the __Host- cookie), the CSP
// lets the page connect back to it, and a socket opened through it closes once the address changes or goes.
import { mkdtempSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Accounts } from '../../src/server/accounts.ts';
import { isHttps, SECURE_SESSION_COOKIE, SESSION_COOKIE } from '../../src/server/auth-http.ts';
import { createHostServer } from '../../src/server/http.ts';
import { Pages } from '../../src/server/pages.ts';
import {
  defaultGateway,
  type PublicAccess,
  PublicAccessSource,
  parsePublicUrl,
  publicAccessFromEnv,
} from '../../src/server/public-url.ts';
import { contentSecurityPolicy } from '../../src/server/static.ts';
import { VncBridge } from '../../src/server/vnc.ts';
import { conversationsHarness } from './helpers/harness.ts';

const gateway = '172.18.0.1';
const publicOrigin = 'https://pi.example.ts.net';
const publicHost = 'pi.example.ts.net';
const runtimeOrigin = 'https://mose.tail1234.ts.net';
const runtimeHost = 'mose.tail1234.ts.net';
const envAccess: PublicAccess = { ...parsePublicUrl(publicOrigin), trustedProxies: new Set([gateway]) };

/** Just what isHttps reads of a request. */
const fakeRequest = (remoteAddress: string, headers: Record<string, string>) =>
  ({ socket: { remoteAddress }, headers }) as unknown as http.IncomingMessage;

describe('MOSE_PUBLIC_URL', () => {
  it('is an https origin without a path', () => {
    expect(parsePublicUrl('https://Pi.Example.ts.net/')).toEqual({
      url: 'https://pi.example.ts.net/',
      origin: 'https://pi.example.ts.net',
      host: 'pi.example.ts.net',
    });
    expect(parsePublicUrl(' https://pi.example.ts.net:8443 ').host).toBe('pi.example.ts.net:8443');
    expect(parsePublicUrl('https://pi.example.ts.net:443').host).toBe('pi.example.ts.net');
    for (const bad of ['http://pi.example.ts.net', 'https://pi.example.ts.net/mose', 'https://a@b.ts.net', 'pi', ''])
      expect(() => parsePublicUrl(bad)).toThrow(/MOSE_PUBLIC_URL/);
  });

  it('trusts the container gateway, or MOSE_TRUSTED_PROXIES instead', () => {
    const routes =
      'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n' +
      'eth0\t00000000\t010012AC\t0003\t0\t0\t0\t00000000\t0\t0\t0\n' +
      'eth0\t000012AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0\n';
    expect(defaultGateway(routes)).toBe(gateway);
    const env = { publicUrl: publicOrigin, routes: () => routes };
    expect(publicAccessFromEnv({ publicUrl: '' })).toBeUndefined();
    expect([...publicAccessFromEnv({ ...env, inContainer: () => true })!.trustedProxies]).toEqual([gateway]);
    // Outside a container the default route is the router, which is no proxy of ours.
    expect([...publicAccessFromEnv({ ...env, inContainer: () => false })!.trustedProxies]).toEqual([]);
    expect([
      ...publicAccessFromEnv({ ...env, inContainer: () => true, trustedProxies: '10.0.0.5, ::ffff:10.0.0.6' })!
        .trustedProxies,
    ]).toEqual(['10.0.0.5', '10.0.0.6']);
    expect(() => publicAccessFromEnv({ ...env, trustedProxies: 'proxy.local' })).toThrow(/MOSE_TRUSTED_PROXIES/);
  });

  it('treats the public host, and https forwarded by a trusted proxy, as HTTPS', () => {
    const local = { host: '127.0.0.1:8787' };
    expect(isHttps(fakeRequest(gateway, { host: publicHost }), envAccess)).toBe(true);
    expect(isHttps(fakeRequest('203.0.113.9', { host: `${publicHost}:443` }), envAccess)).toBe(true);
    expect(isHttps(fakeRequest(gateway, { ...local, 'x-forwarded-proto': 'https' }), envAccess)).toBe(true);
    expect(isHttps(fakeRequest(`::ffff:${gateway}`, { ...local, 'x-forwarded-proto': 'https' }), envAccess)).toBe(true);
    expect(isHttps(fakeRequest(gateway, { ...local, forwarded: 'for=1.2.3.4;proto=https' }), envAccess)).toBe(true);
    // Anyone else's header is not believed, nor is plain http.
    expect(isHttps(fakeRequest('192.168.1.20', { ...local, 'x-forwarded-proto': 'https' }), envAccess)).toBe(false);
    expect(isHttps(fakeRequest(gateway, { ...local, 'x-forwarded-proto': 'http' }), envAccess)).toBe(false);
    expect(isHttps(fakeRequest(gateway, local), envAccess)).toBe(false);
    // Without an address the gateway and the public host are nobody special.
    expect(isHttps(fakeRequest(gateway, { ...local, 'x-forwarded-proto': 'https' }))).toBe(false);
    expect(isHttps(fakeRequest(gateway, { host: publicHost }))).toBe(false);
  });

  it('lets the page connect back to the public host in its CSP, and only the page', () => {
    expect(contentSecurityPolicy('/', '127.0.0.1:8787', publicHost)).toContain(
      `connect-src 'self' ws://127.0.0.1:8787 wss://127.0.0.1:8787 wss://${publicHost};`,
    );
    expect(contentSecurityPolicy('/', publicHost, publicHost)).toContain(
      `connect-src 'self' ws://${publicHost} wss://${publicHost};`,
    );
    expect(contentSecurityPolicy('/mermaid-frame.html', '127.0.0.1:8787', publicHost)).not.toContain(publicHost);
  });
});

describe('PublicAccessSource', () => {
  it('sets and clears a runtime address, telling each change once', () => {
    const source = new PublicAccessSource();
    const changes: (PublicAccess | undefined)[] = [];
    const off = source.onChange(access => changes.push(access));
    expect(source.current()).toBeUndefined();
    source.setRuntime('https://Mose.Tail1234.ts.net/');
    expect(source.current()).toEqual({
      url: `${runtimeOrigin}/`,
      origin: runtimeOrigin,
      host: runtimeHost,
      trustedProxies: new Set(),
    });
    expect(source.kind()).toBe('runtime');
    source.setRuntime(runtimeOrigin);
    expect(() => source.setRuntime('http://mose.tail1234.ts.net')).toThrow(/https/);
    expect(changes).toHaveLength(1);
    source.clearRuntime();
    expect(source.current()).toBeUndefined();
    expect(source.kind()).toBeUndefined();
    expect(changes).toEqual([expect.anything(), undefined]);
    off();
    source.setRuntime(runtimeOrigin);
    expect(changes).toHaveLength(2);
  });

  it('lets MOSE_PUBLIC_URL win over a runtime address, adding runtime proxies to its own', () => {
    const source = new PublicAccessSource(envAccess);
    source.setRuntime(runtimeOrigin);
    expect(source.current()).toBe(envAccess);
    expect(source.kind()).toBe('env');
    source.addTrustedProxy('172.18.0.7');
    expect([...source.current()!.trustedProxies]).toEqual([gateway, '172.18.0.7']);
    expect(() => source.addTrustedProxy('tailscale')).toThrow(/IP address/);
  });
});

describe('the host with a runtime public address', () => {
  let server: http.Server | undefined;
  afterEach(() => server?.close());

  async function start() {
    const accounts = new Accounts();
    const { token } = (await accounts.create('ada', 'correct horse'))!;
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
    const webDist = mkdtempSync(join(tmpdir(), 'mose-public-'));
    writeFileSync(join(webDist, 'index.html'), '<!doctype html>');
    const publicAccess = new PublicAccessSource();
    server = createHostServer({ accounts, pages, vnc, webDist, log: () => {}, publicAccess });
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    /** A raw request (fetch cannot set Host), as Tailscale Serve forwards it: the public Host kept. */
    const call = (path: string, headers: Record<string, string>, method = 'GET', body?: string) =>
      new Promise<http.IncomingMessage>((resolve, reject) => {
        const req = http.request({ port, path, method, headers: { host: runtimeHost, ...headers } }, resolve);
        req.on('error', reject);
        req.end(body);
      });
    /** A WebSocket upgrade to /ws; the socket when it opened, else the refusal's status. */
    const upgrade = (headers: Record<string, string>) =>
      new Promise<Socket | number>((resolve, reject) => {
        const req = http.request({
          port,
          path: '/ws',
          headers: {
            host: runtimeHost,
            connection: 'Upgrade',
            upgrade: 'websocket',
            'sec-websocket-version': '13',
            'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
            ...headers,
          },
        });
        req.on('upgrade', (_res, socket) => resolve(socket));
        req.on('response', res => resolve(res.statusCode ?? 0));
        req.on('error', reject);
        req.end();
      });
    return { publicAccess, call, upgrade, token, port };
  }

  it('takes the address, its Origin and its __Host- cookie once set, and refuses them once cleared', async () => {
    const { publicAccess, call, token } = await start();
    const secure = { cookie: `${SECURE_SESSION_COOKIE}=${token}` };
    expect((await call('/api/auth/status', secure)).statusCode).toBe(403);

    publicAccess.setRuntime(runtimeOrigin);
    const status = await call('/api/auth/status', secure);
    expect(status.statusCode).toBe(200);
    // Over the public address the page is HTTPS: the plain cookie is not its session.
    const plain = await call('/api/auth/status', { cookie: `${SESSION_COOKIE}=${token}` });
    const read = (res: http.IncomingMessage) =>
      new Promise<unknown>(resolve => {
        let text = '';
        res.on('data', chunk => (text += chunk)).on('end', () => resolve(JSON.parse(text)));
      });
    expect(await read(status)).toMatchObject({ signedIn: true });
    expect(await read(plain)).toMatchObject({ signedIn: false });
    const login = await call(
      '/api/auth/login',
      { origin: runtimeOrigin, 'content-type': 'application/json' },
      'POST',
      JSON.stringify({ username: 'ada', password: 'correct horse' }),
    );
    expect(login.statusCode).toBe(204);
    expect(String(login.headers['set-cookie'])).toMatch(new RegExp(`^${SECURE_SESSION_COOKIE}=.*; Secure$`));
    const crossSite = await call(
      '/api/auth/logout',
      { origin: 'https://evil.example', 'content-type': 'application/json' },
      'POST',
      '{}',
    );
    expect(crossSite.statusCode).toBe(403);
    const page = await call('/', {});
    expect(page.headers['content-security-policy']).toContain(`wss://${runtimeHost}`);

    publicAccess.clearRuntime();
    expect((await call('/api/auth/status', secure)).statusCode).toBe(403);
  });

  it('opens /ws from the public origin, refuses other origins, and closes it when the address goes', async () => {
    const { publicAccess, upgrade, token } = await start();
    const cookie = `${SECURE_SESSION_COOKIE}=${token}`;
    publicAccess.setRuntime(runtimeOrigin);
    expect(await upgrade({ origin: 'https://evil.example', cookie })).toBe(403);
    const socket = await upgrade({ origin: runtimeOrigin, cookie });
    expect(typeof socket).toBe('object');
    const closed = new Promise<void>(resolve => (socket as Socket).once('close', () => resolve()));
    // Another runtime address: pages that came in through the old one close.
    publicAccess.setRuntime('https://mose-1.tail1234.ts.net');
    await closed;
    expect(await upgrade({ origin: runtimeOrigin, cookie })).toBe(403);
  });

  it('keeps a socket from this computer open when the address goes', async () => {
    const { publicAccess, upgrade, token, port } = await start();
    publicAccess.setRuntime(runtimeOrigin);
    const local = await upgrade({
      host: `127.0.0.1:${port}`,
      origin: `http://127.0.0.1:${port}`,
      cookie: `mose_session=${token}`,
    });
    expect(typeof local).toBe('object');
    let closed = false;
    (local as Socket).once('close', () => (closed = true));
    publicAccess.clearRuntime();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(closed).toBe(false);
    (local as Socket).destroy();
  });
});
