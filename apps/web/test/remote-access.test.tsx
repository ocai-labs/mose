// Settings → Devices → Remote access: the Tailscale sidecar's state from the host, as the page shows it.
import type { RemoteAccessState, SettingsState } from '@mose/protocol';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { RemoteAccessSettings, remoteAccessNote } from '@/components/settings/devices.tsx';
import { AppContext } from '@/lib/connection/context.ts';
import { Session } from '@/lib/connection/session.ts';
import { fakeTransport } from './helpers.tsx';

const base: SettingsState = { timeZone: 'UTC', defaultTimeZone: 'UTC', custom: false };
const loginUrl = 'https://login.tailscale.com/a/1a2b3c';
const dnsName = 'mose.tail1234.ts.net';

function render(remoteAccess: RemoteAccessState | undefined, patch: Partial<SettingsState> = {}) {
  const session = new Session(fakeTransport().transport);
  const state = { ...base, ...patch, ...(remoteAccess ? { remoteAccess } : {}) };
  session.store.set(app => ({ ...app, link: 'open', settings: { state } }));
  return renderToStaticMarkup(
    <AppContext value={{ session }}>
      <RemoteAccessSettings />
    </AppContext>,
  );
}
/** The switch's button (it carries the id, the checked state and disabled). */
const switchOf = (html: string) => html.match(/<[^>]*id="settings-remote-access"[^>]*>/)?.[0] ?? '';
const qrLabels = (html: string) => [...html.matchAll(/aria-label="(QR code[^"]*)"/g)].map(match => match[1]);

describe('Remote access in Settings', () => {
  it('is absent when the host has no Tailscale sidecar', () => {
    expect(render(undefined)).toBe('');
  });

  it('is off by default, with the switch to turn it on', () => {
    const html = render({ state: 'off' });
    expect(html).toContain('Remote access with Tailscale');
    expect(html).toContain('Open mose from anywhere through Tailscale');
    expect(switchOf(html)).not.toMatch(/aria-checked="true"|checked=""/);
    expect(switchOf(html)).not.toContain('disabled');
    expect(qrLabels(html)).toEqual([]);
  });

  it('shows the sign-in link with a QR code while Tailscale waits for a sign-in', () => {
    const html = render({ state: 'needs-login', loginUrl });
    expect(html).toContain('Sign in to Tailscale to add mose to your tailnet.');
    expect(qrLabels(html)).toEqual(['QR code for the Tailscale sign-in link']);
    expect(html).toContain(`href="${loginUrl}"`);
    expect(html).toContain('Open sign-in page');
    expect(switchOf(html)).toMatch(/aria-checked="true"|checked=""/);
    // Not yet: who can open it is chosen once signed in.
    expect(html).not.toContain('Only my devices');
  });

  it('never turns a link that is not https into one', () => {
    const html = render({ state: 'needs-login', loginUrl: 'javascript:alert(1)' });
    expect(html).not.toContain('javascript:');
    expect(qrLabels(html)).toEqual([]);
  });

  it('once signed in, offers Only my devices (recommended) or Anyone with the link', () => {
    const html = render({ state: 'connected', dnsName });
    expect(html).toContain(`On your tailnet as ${dnsName}.`);
    expect(html).toContain('Only my devices');
    expect(html).toContain('Recommended');
    expect(html).toContain('Anyone with the link');
    expect(html).toContain('only your password protects it');
    expect(html).toContain('Choose who can open mose to get its address.');
    expect(html).toContain('Sign out');
    expect(qrLabels(html)).toEqual([]);
  });

  it('shows the address with a QR code once shared', () => {
    const html = render({ state: 'connected', mode: 'serve', dnsName, url: `https://${dnsName}/` });
    expect(qrLabels(html)).toEqual(['QR code for the remote address']);
    expect(html).toContain(`https://${dnsName}/`);
    expect(html).toContain('Scan it on a device signed in to your tailnet');
    expect(html).not.toContain('Choose who can open mose');
    const funnel = render({ state: 'connected', mode: 'funnel', dnsName, url: `https://${dnsName}/` });
    expect(funnel).toContain('open this address anywhere');
    // The warning stands out while Funnel is on.
    expect(funnel).toMatch(/text-destructive">Anyone on the internet can reach the page/);
  });

  it('when the tailnet does not allow Funnel, shows the admin link and Try again', () => {
    const adminUrl = 'https://login.tailscale.com/f/funnel?node=nXYZ';
    const html = render({
      state: 'connected',
      mode: 'funnel',
      dnsName,
      adminUrl,
      error: 'Your tailnet does not allow Funnel for mose yet. Open the link, allow it, then try again.',
    });
    expect(html).toContain('Your tailnet does not allow Funnel for mose yet.');
    expect(html).toContain(`href="${adminUrl}"`);
    expect(html).toContain('Open Tailscale admin console');
    expect(html).toContain('Try again</button>');
    expect(qrLabels(html)).toEqual([]);
  });

  it('is disabled with a one-line reason while MOSE_PUBLIC_URL is set', () => {
    const reason = 'Set by MOSE_PUBLIC_URL on the host; remove it to use Tailscale from here.';
    const html = render(
      { state: 'off', unavailable: reason },
      { publicUrl: 'https://pi.example.ts.net/', publicUrlFrom: 'env' },
    );
    expect(html).toContain(reason);
    expect(switchOf(html)).toContain('disabled');
  });

  it('is disabled with pnpm start, saying where it works, even when it was left on', () => {
    const html = render({
      state: 'off',
      mode: 'serve',
      unavailable: 'Available when mose runs with pnpm host:docker.',
    });
    expect(html).toContain('Available when mose runs with pnpm host:docker.');
    expect(switchOf(html)).toContain('disabled');
    expect(switchOf(html)).not.toMatch(/aria-checked="true"|checked=""/);
    expect(html).not.toContain('Only my devices');
  });

  it('words each state in one line', () => {
    expect(remoteAccessNote({ state: 'starting' }).text).toBe('Starting Tailscale…');
    expect(remoteAccessNote({ state: 'error', error: 'Could not start Tailscale: no Docker' })).toEqual({
      text: 'Could not start Tailscale: no Docker',
      bad: true,
    });
    expect(remoteAccessNote({ state: 'needs-login', loginUrl, busy: true }).text).toBe('Working…');
    expect(remoteAccessNote({ state: 'connected', dnsName, busy: true }).text).toBe(`On your tailnet as ${dnsName}.`);
  });
});
