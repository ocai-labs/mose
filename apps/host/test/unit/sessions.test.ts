// Settings → Devices: the signed-in browsers (most recently used first, the asking one marked, never a token hash) and
// signing one out, which closes its pages at once; signing out the asking browser also clears its cookie.
import { mkdtempSync } from 'node:fs';
import type http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionsListSchema } from '@mose/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { Accounts } from '../../src/server/accounts.ts';
import { createHostServer } from '../../src/server/http.ts';
import { Pages } from '../../src/server/pages.ts';
import { VncBridge } from '../../src/server/vnc.ts';
import { conversationsHarness } from './helpers/harness.ts';

describe('signed-in browsers', () => {
  let server: http.Server | undefined;
  afterEach(() => server?.close());

  async function start() {
    let now = Date.parse('2026-12-07T08:00:00Z');
    const accounts = new Accounts(undefined, { now: () => new Date(now) });
    const h = conversationsHarness([]);
    const closed: string[] = [];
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
    pages.closeSession = id => void closed.push(id);
    const vnc = new VncBridge({
      spawn: () => {
        throw new Error('no box');
      },
      sessionActive: id => accounts.isActive(id),
      log: () => {},
    });
    const dir = mkdtempSync(join(tmpdir(), 'mose-sessions-'));
    server = createHostServer({ accounts, pages, vnc, webDist: dir, log: () => {} });
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const signIn = async (path: string, userAgent: string) => {
      const response = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: base, 'user-agent': userAgent },
        body: JSON.stringify({ username: 'ada', password: 'correct horse' }),
      });
      now += 60_000;
      return response.headers.get('set-cookie')!.split(';')[0]!;
    };
    return { base, signIn, closed };
  }

  it('lists the browsers signed in, the newest first, and marks the one asking', async () => {
    const { base, signIn } = await start();
    const laptop = await signIn('/api/auth/setup', 'Mozilla/5.0 (Windows NT 10.0) Chrome/150.0');
    const phone = await signIn('/api/auth/login', 'Mozilla/5.0 (iPhone) Safari/605.1');
    expect((await fetch(`${base}/api/auth/sessions`)).status).toBe(401);
    const response = await fetch(`${base}/api/auth/sessions`, { headers: { cookie: laptop } });
    expect(response.status).toBe(200);
    const list = SessionsListSchema.parse(await response.json());
    expect(list.username).toBe('ada');
    expect(list.sessions.map(session => [session.userAgent, session.current])).toEqual([
      ['Mozilla/5.0 (iPhone) Safari/605.1', false],
      ['Mozilla/5.0 (Windows NT 10.0) Chrome/150.0', true],
    ]);
    expect(JSON.stringify(list)).not.toMatch(/tokenHash|mose_session/);
    expect(phone).toMatch(/^mose_session=/);
  });

  it('signs another browser out and closes its pages, and refuses an unknown one or another origin', async () => {
    const { base, signIn, closed } = await start();
    const laptop = await signIn('/api/auth/setup', 'Laptop');
    const phone = await signIn('/api/auth/login', 'Phone');
    const list = SessionsListSchema.parse(
      await (await fetch(`${base}/api/auth/sessions`, { headers: { cookie: laptop } })).json(),
    );
    const other = list.sessions.find(session => !session.current)!;
    const remove = (id: string, cookie: string, origin = base) =>
      fetch(`${base}/api/auth/sessions/${id}`, { method: 'DELETE', headers: { cookie, origin } });
    expect((await remove(other.id, laptop, 'https://evil.example')).status).toBe(403);
    const removed = await remove(other.id, laptop);
    expect(removed.status).toBe(204);
    expect(removed.headers.get('set-cookie')).toBeNull();
    expect(closed).toEqual([other.id]);
    expect((await fetch(`${base}/api/auth/status`, { headers: { cookie: phone } })).status).toBe(200);
    expect(await (await fetch(`${base}/api/auth/status`, { headers: { cookie: phone } })).json()).toMatchObject({
      signedIn: false,
    });
    expect((await remove(other.id, laptop)).status).toBe(404);
    const self = list.sessions.find(session => session.current)!;
    const out = await remove(self.id, laptop);
    expect(out.status).toBe(204);
    expect(out.headers.get('set-cookie')).toMatch(/Max-Age=0/);
  });

  it('changes the password with the current one, signing every other browser out and keeping this one', async () => {
    const { base, signIn, closed } = await start();
    const laptop = await signIn('/api/auth/setup', 'Laptop');
    const phone = await signIn('/api/auth/login', 'Phone');
    const change = (body: object, cookie?: string, origin = base) =>
      fetch(`${base}/api/auth/password`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin, ...(cookie ? { cookie } : {}) },
        body: JSON.stringify(body),
      });
    expect((await change({ currentPassword: 'correct horse', newPassword: 'battery staple' })).status).toBe(401);
    expect(
      (
        await change(
          { currentPassword: 'correct horse', newPassword: 'battery staple' },
          laptop,
          'https://evil.example',
        )
      ).status,
    ).toBe(403);
    expect((await change({ currentPassword: 'correct horse', newPassword: 'short' }, laptop)).status).toBe(400);
    const wrong = await change({ currentPassword: 'not the one', newPassword: 'battery staple' }, laptop);
    expect(wrong.status).toBe(403);
    expect(closed).toEqual([]);

    const changed = await change({ currentPassword: 'correct horse', newPassword: 'battery staple' }, laptop);
    expect(changed.status).toBe(204);
    expect(closed).toHaveLength(1);
    const status = async (cookie: string) =>
      (await (await fetch(`${base}/api/auth/status`, { headers: { cookie } })).json()) as { signedIn: boolean };
    expect((await status(laptop)).signedIn).toBe(true);
    expect((await status(phone)).signedIn).toBe(false);
    const login = (password: string) =>
      fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: base },
        body: JSON.stringify({ username: 'ada', password }),
      });
    expect((await login('correct horse')).status).toBe(401);
    expect((await login('battery staple')).status).toBe(204);
  });
});
