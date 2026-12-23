// The settings pages on the new connection layer: what they show before and without the host's answer, and what
// their actions send.
import type { SettingsState } from '@mose/protocol';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccountPage } from '@/components/settings/account.tsx';
import { Developer } from '@/components/settings/developer.tsx';
import { addressHost, Devices, SessionList } from '@/components/settings/devices.tsx';
import { SettingsPending } from '@/components/settings/shared.tsx';
import { PlanLimitsCard, TokenTable } from '@/components/settings/usage.tsx';
import { changePassword, describeClient, listSessions, revokeSession } from '@/lib/auth.ts';
import { AppContext } from '@/lib/connection/context.ts';
import { type AppState, Session } from '@/lib/connection/session.ts';
import { type FakeSocket, fakeTransport, settle } from './helpers.tsx';

const settings: SettingsState = {
  timeZone: 'Asia/Shanghai',
  defaultTimeZone: 'UTC',
  custom: true,
  lanAccess: true,
  lan: { listening: true, urls: ['http://192.168.1.23:8787/', 'http://10.0.0.5:8787/'] },
};

function render(node: ReactNode, patch: Partial<AppState> = {}) {
  const session = new Session(fakeTransport().transport);
  session.store.set(state => ({ ...state, link: 'open', ...patch }));
  return renderToStaticMarkup(<AppContext value={{ session }}>{node}</AppContext>);
}

async function connect() {
  const { transport, sockets } = fakeTransport();
  const session = new Session(transport);
  session.start();
  await settle();
  const socket = sockets[0]! as FakeSocket;
  socket.open();
  const last = () => socket.sent.at(-1) as { t: string; requestId: string };
  return { session, socket, last };
}

describe('a settings page before its data', () => {
  it('shows the empty state when the host has not built it, with nothing to retry', () => {
    const html = render(<SettingsPending unavailable onRetry={() => {}} />);
    expect(html).toContain('Not connected yet');
    expect(html).not.toContain('Retry');
  });
  it('shows why it could not load, with Retry, or a spinner while it loads', () => {
    const failed = render(<SettingsPending error="Request timed out" onRetry={() => {}} />);
    expect(failed).toContain('Couldn&#x27;t load this');
    expect(failed).toContain('Request timed out');
    expect(failed).toContain('Retry');
    expect(render(<SettingsPending onRetry={() => {}} />)).toContain('role="status"');
  });
});

describe('Settings → Account', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('offers Change password under the sign-in, saying it signs every other browser out', () => {
    const html = render(<AccountPage />);
    expect(html).toContain('Change password');
    expect(html).toContain('Changing it signs out every other browser and app.');
  });
  it('posts the current and new password, and names a wrong current password', async () => {
    const calls: [string, RequestInit][] = [];
    let status = 204;
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
      calls.push([path, init]);
      return new Response(status === 204 ? null : JSON.stringify({ error: 'The current password is wrong.' }), {
        status,
      });
    });
    await changePassword('correct horse', 'battery staple');
    expect(calls[0]![0]).toBe('/api/auth/password');
    expect(JSON.parse(String(calls[0]![1].body))).toEqual({
      currentPassword: 'correct horse',
      newPassword: 'battery staple',
    });
    status = 403;
    await expect(changePassword('nope', 'battery staple')).rejects.toThrow('The current password is wrong');
  });
});

describe('Settings → Devices', () => {
  afterEach(() => vi.unstubAllGlobals());
  const signedIn = (id: string, userAgent: string | undefined, current = false) => ({
    id,
    ...(userAgent ? { userAgent } : {}),
    createdAt: '2026-12-01T08:00:00.000Z',
    lastSeenAt: '2026-12-13T08:00:00.000Z',
    expiresAt: '2027-01-12T08:00:00.000Z',
    current,
  });
  it('lists the signed-in browsers and apps, each but this one with a sign-out button', () => {
    const html = render(
      <SessionList
        sessions={[
          signedIn(
            'a',
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/140.0 Safari/537.36',
            true,
          ),
          signedIn('b', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1'),
          signedIn('c', undefined),
        ]}
        onChange={() => {}}
      />,
    );
    expect(html).toContain('Chrome on macOS');
    expect(html).toContain(' · This browser');
    expect(html).toContain('Safari on iOS');
    expect(html).toContain('Unknown browser');
    expect(html).toContain('Last active ');
    expect(html).not.toContain('aria-label="Sign out Chrome on macOS"');
    expect(html).toContain('aria-label="Sign out Safari on iOS"');
    expect(html).toContain('aria-label="Sign out Unknown browser"');
  });
  it('names a browser from its User-Agent', () => {
    expect(describeClient({ userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/140.0 Safari/537.36 Edg/140.0' })).toBe(
      'Edge on Windows',
    );
    expect(describeClient({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Firefox/140.0' })).toBe(
      'Firefox on Linux',
    );
    expect(describeClient({ userAgent: 'Mose/1 (Android 15)' })).toBe('Android');
    expect(describeClient({})).toBe('Unknown browser');
  });
  it('reads the list and signs one out through the host', async () => {
    const calls: [string, RequestInit][] = [];
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
      calls.push([path, init]);
      if (init.method === 'DELETE') return new Response(null, { status: 204 });
      return new Response(JSON.stringify({ username: 'kim', sessions: [signedIn('a', undefined, true)] }));
    });
    expect((await listSessions()).sessions.map(session => session.id)).toEqual(['a']);
    await revokeSession('b/c');
    expect(calls.map(([path, init]) => `${init.method} ${path}`)).toEqual([
      'GET /api/auth/sessions',
      'DELETE /api/auth/sessions/b%2Fc',
    ]);
  });
  it('shows LAN access with its QR code', () => {
    const html = render(<Devices />, { settings: { state: settings } });
    expect(html).toContain('Allow LAN access');
    expect(html).toContain('aria-label="QR code for the LAN link"');
    expect(html).toContain('http://192.168.1.23:8787/');
    expect(html).toContain('Other addresses: 10.0.0.5:8787');
  });
  it('lists another address as host:port, and one that does not parse as it is', () => {
    expect(addressHost('http://10.0.0.5:8787/')).toBe('10.0.0.5:8787');
    expect(addressHost('not a url')).toBe('not a url');
    const lan = { listening: true, urls: ['http://192.168.1.23:8787/', 'not a url', 'http://[fe80::1]:8787/'] };
    const html = render(<Devices />, { settings: { state: { ...settings, lan } } });
    expect(html).toContain('Other addresses: not a url, [fe80::1]:8787');
  });
  it('waits for the settings before LAN access', () => {
    const html = render(<Devices />);
    expect(html).not.toContain('Allow LAN access');
    expect(html).toContain('role="status"');
  });
});

describe('Settings → Usage and Developer', () => {
  it('lays the token totals out by period', () => {
    const totals = { input: 12_300, cached: 9_225, output: 950, reasoning: 0, turns: 3 };
    const html = render(<TokenTable tokens={{ last5h: totals, today: totals, last7d: totals }} />);
    for (const label of ['5 hours', 'Today', '7 days', 'Input', 'Cache hits', 'Output', 'Reasoning', 'Turns'])
      expect(html).toContain(label);
    expect(html).toContain('12.3K');
    expect(html).toContain('75%');
  });
  it("shows the ChatGPT plan's windows, their resets and its credits", () => {
    const now = Date.UTC(2026, 11, 11, 12);
    const html = render(
      <PlanLimitsCard
        now={now}
        limits={{
          planType: 'plus',
          primary: { usedPercent: 76.4, windowMinutes: 300, resetsAt: now / 1000 + 95 * 60 },
          secondary: { usedPercent: 18, windowMinutes: 10_080 },
          credits: { hasCredits: false, unlimited: false },
          updatedAt: new Date(now).toISOString(),
        }}
      />,
    );
    for (const text of [
      'Plus plan',
      '5 hours limit · Resets in 2 hours',
      '76% used',
      'Weekly limit',
      'Reset time unknown',
      '18% used',
      'Additional credits',
      'None',
    ])
      expect(html).toContain(text);
    expect(render(<PlanLimitsCard limits={{ updatedAt: 'x' }} />)).toBe('');
  });
  it('shows the model, the link to the host and the protocol, and no log list', () => {
    const html = render(<Developer />, { model: { model: 'deepseek/deepseek-v4.1-flash' } });
    expect(html).toContain('deepseek/deepseek-v4.1-flash');
    expect(html).toContain('Connected');
    expect(html).toContain('Protocol');
    // A Logs section is not part of this page.
    expect(html).not.toContain('Logs');
  });
});

describe('settings over the connection', () => {
  it('saves a change, and the new settings follow in settings', async () => {
    const { session, socket, last } = await connect();
    const saved = session.domains.settings.set({ browser: { homePage: null } });
    expect(last()).toMatchObject({ t: 'settings.set', browser: { homePage: null } });
    socket.receive({ t: 'settings.saved', requestId: last().requestId });
    await saved;
    socket.receive({ t: 'settings', ...settings, browser: { search: 'bing' } });
    expect(session.store.get().settings.state?.browser).toEqual({ search: 'bing' });

    const shared = session.domains.settings.shareRemoteAccess('serve');
    expect(last()).toMatchObject({ t: 'remoteAccess.share', mode: 'serve' });
    socket.receive({ t: 'settings.saved', requestId: last().requestId });
    await shared;
  });
});
