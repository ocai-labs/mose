// General settings: the time zone reaches every local-time helper at once and survives a restart, the avatar must be
// a real picture, a refused change saves nothing, and LAN access moves the host's listener live (taking LAN Host
// names only while it is on, and dropping LAN connections when it goes off). Over the pages socket: settings.get,
// settings.set answered by settings.saved after every page got the new settings, and refusals as input errors.
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServerMessage } from '@mose/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { hostList } from '../../src/config.ts';
import { hostSettings } from '../../src/server/host-settings.ts';
import { isLoopback, LanAccess, lanAddresses, lanHosts } from '../../src/server/lan.ts';
import { Pages } from '../../src/server/pages.ts';
import { isAvatar, SettingsRefusal, UserSettings } from '../../src/server/settings.ts';
import type { WebSocketConnection } from '../../src/server/websocket.ts';
import { hostZone, localDate, setUserZone, timeContext, userZone } from '../../src/shared/time.ts';
import { conversationsHarness } from './helpers/harness.ts';

const dir = () => mkdtempSync(join(tmpdir(), 'mose-settings-'));
const PNG = `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]).toString('base64')}`;

afterEach(() => setUserZone(undefined));

describe('user settings', () => {
  it('moves every local-time helper to the chosen zone at once, keeps it across restarts, and goes back on null', () => {
    const file = join(dir(), 'settings.json');
    const settings = new UserSettings(file);
    const at = Date.parse('2026-12-07T20:30:00Z');
    settings.set({ timeZone: 'Asia/Tokyo' });
    expect(userZone()).toBe('Asia/Tokyo');
    expect(localDate(at)).toBe('2026-12-08');
    expect(timeContext(at)).toContain('time zone Asia/Tokyo (UTC+09:00)');
    settings.set({ timeZone: 'America/Los_Angeles' });
    expect(localDate(at)).toBe('2026-12-07');
    setUserZone(undefined);
    expect(new UserSettings(file).timeZone).toBe('America/Los_Angeles');
    expect(userZone()).toBe('America/Los_Angeles');
    settings.set({ timeZone: null });
    expect(userZone()).toBe(hostZone());
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({});
  });

  it('refuses a zone that is not one, or an avatar that is not a picture, and then saves nothing at all', () => {
    const settings = new UserSettings(join(dir(), 'settings.json'));
    for (const bad of ['+08:00', 'Mars/Olympus', '../etc', 'x'.repeat(65)])
      expect(() => settings.set({ timeZone: bad, lanAccess: true })).toThrow(SettingsRefusal);
    expect(() => settings.set({ avatar: 'data:image/png;base64,AAAA', lanAccess: true })).toThrow(SettingsRefusal);
    expect(() => settings.set({ avatar: 'https://example.com/a.png' })).toThrow(SettingsRefusal);
    expect(settings.lanAccess).toBe(false);
    settings.set({ avatar: PNG, lanAccess: true });
    expect(settings.avatar).toBe(PNG);
    settings.set({ avatar: null, lanAccess: false });
    expect(settings.avatar).toBeUndefined();
    expect(settings.lanAccess).toBe(false);
  });

  it('checks the picture by its bytes and its size', () => {
    expect(isAvatar(PNG)).toBe(true);
    expect(isAvatar(PNG.replace('image/png', 'image/jpeg'))).toBe(false);
    expect(isAvatar(`${PNG}${'A'.repeat(2_000_000)}`)).toBe(false);
  });

  it('starts with the defaults from a broken file, and leaves out a stored zone that is not one', () => {
    const folder = dir();
    const lines: string[] = [];
    writeFileSync(join(folder, 'broken.json'), '{not json');
    new UserSettings(join(folder, 'broken.json'), line => lines.push(line));
    writeFileSync(join(folder, 'odd.json'), JSON.stringify({ timeZone: 'Nowhere/Land', lanAccess: 'yes' }));
    const odd = new UserSettings(join(folder, 'odd.json'), line => lines.push(line));
    expect(odd.timeZone).toBeUndefined();
    expect(odd.lanAccess).toBe(false);
    expect(lines).toEqual([
      '[settings] settings.json is unreadable; using defaults',
      '[settings] Ignored an invalid time zone',
    ]);
  });
});

const interfaces = {
  'vEthernet (WSL)': [{ address: '172.20.0.1', family: 'IPv4', internal: false }],
  Ethernet: [
    { address: '10.0.0.5', family: 'IPv4', internal: false },
    { address: 'fe80::1', family: 'IPv6', internal: false },
  ],
  'Wi-Fi': [
    { address: '192.168.1.23', family: 'IPv4', internal: false },
    { address: '169.254.3.3', family: 'IPv4', internal: false },
  ],
  Loopback: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
} as unknown as NodeJS.Dict<import('node:os').NetworkInterfaceInfo[]>;

describe('LAN addresses', () => {
  it('offers home-network IPv4 addresses first and leaves out virtual switches, link-local and loopback', () => {
    expect(lanAddresses(false, interfaces)).toEqual(['192.168.1.23', '10.0.0.5']);
    expect(lanAddresses(true, interfaces)).toEqual(['192.168.1.23', '10.0.0.5', '172.20.0.1']);
    expect(lanHosts(8787, interfaces)).toContain('172.20.0.1:8787');
  });

  it('tells loopback peers apart', () => {
    expect(['127.0.0.1', '::1', '::ffff:127.0.0.1'].every(isLoopback)).toBe(true);
    expect(['192.168.1.23', '::ffff:10.0.0.5', undefined].some(isLoopback)).toBe(false);
  });
});

describe('LAN access', () => {
  let server: http.Server | undefined;
  afterEach(() => server?.close());

  async function listening(lan: LanAccess) {
    server = http.createServer((_req, res) => res.end('ok'));
    lan.attach(server);
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    return server;
  }

  it('moves the listener to every address and back, taking LAN Host names only while it is on', async () => {
    let changes = 0;
    const lan = new LanAccess({
      port: 0,
      listen: '127.0.0.1',
      changed: () => changes++,
      log: () => {},
      interfaces: () => interfaces,
    });
    const s = await listening(lan);
    const port = (s.address() as { port: number }).port;
    expect(lan.hostOk(`192.168.1.23:${port}`)).toBe(false);
    await lan.apply(true);
    expect((s.address() as { address: string }).address).toBe('0.0.0.0');
    expect((s.address() as { port: number }).port).toBe(port);
    expect(lan.hostOk(`192.168.1.23:${port}`)).toBe(true);
    expect(lan.hostOk(`evil.example:${port}`)).toBe(false);
    expect(lan.state()).toEqual({
      listening: true,
      urls: [`http://192.168.1.23:${port}/`, `http://10.0.0.5:${port}/`],
    });
    // A page from another machine and one from this computer: only the first is dropped when access goes off.
    const peer = (remoteAddress: string) => ({
      remoteAddress,
      destroyed: false,
      once() {},
      destroy() {
        this.destroyed = true;
      },
    });
    const [phone, here] = [peer('192.168.1.40'), peer('127.0.0.1')];
    // Handed to LanAccess's own connection listener (the HTTP server's would read from them).
    const track = s.listeners('connection').at(-1) as (socket: unknown) => void;
    track(phone);
    track(here);
    await lan.apply(false);
    expect([phone.destroyed, here.destroyed]).toEqual([true, false]);
    expect((s.address() as { address: string }).address).toBe('127.0.0.1');
    expect(lan.hostOk(`192.168.1.23:${port}`)).toBe(false);
    expect(lan.state()).toEqual({ listening: false, urls: [] });
    expect(changes).toBe(2);
    // Still serving on this computer.
    expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe('ok');
  });

  it('offers no switch when the host was not started on 127.0.0.1 (in Docker)', async () => {
    const lan = new LanAccess({ port: 0, listen: '0.0.0.0', changed: () => {}, log: () => {} });
    await listening(lan);
    await lan.apply(true);
    expect(lan.listening).toBe(false);
    expect(lan.state()).toEqual({ listening: false, urls: [], fixed: true });
    expect(lan.hostOk('192.168.1.96:8787')).toBe(false);
  });

  it('in Docker with LAN access takes only the LAN Host names docker-up named, and lists the addresses', async () => {
    const fixedHosts = hostList(' 192.168.1.96:8787, Studio-PC.local:8787,, evil example:8787 ,http://x:1');
    expect(fixedHosts).toEqual(['192.168.1.96:8787', 'studio-pc.local:8787']);
    const lan = new LanAccess({ port: 0, listen: '0.0.0.0', fixedHosts, changed: () => {}, log: () => {} });
    await listening(lan);
    expect(lan.hostOk('192.168.1.96:8787')).toBe(true);
    expect(lan.hostOk('STUDIO-PC.local:8787')).toBe(true);
    // Another port, another address, or a DNS-rebinding name: refused.
    expect(lan.hostOk('192.168.1.96:8788')).toBe(false);
    expect(lan.hostOk('192.168.1.97:8787')).toBe(false);
    expect(lan.hostOk('attacker.example:8787')).toBe(false);
    expect(lan.hostOk(undefined)).toBe(false);
    expect(lan.state()).toEqual({ listening: true, urls: ['http://192.168.1.96:8787/'], fixed: true });
    // The switch's host ignores names it was given: its own reading of the interfaces decides.
    const switched = new LanAccess({ port: 0, listen: '127.0.0.1', fixedHosts, changed: () => {}, log: () => {} });
    expect(switched.hostOk('192.168.1.96:8787')).toBe(false);
  });
});

function socket() {
  const received: ServerMessage[] = [];
  const ws = {
    bufferedBytes: 0,
    onText: (_text: string) => {},
    onBinary: () => {},
    onClose: () => {},
    send: (text: string) => received.push(JSON.parse(text)),
    close() {},
  };
  return { ws, received };
}

describe('settings over the pages socket', () => {
  it('answers settings.get, saves a change for every page, and refuses a bad one with its text', async () => {
    let pages: Pages | undefined;
    const domain = hostSettings({
      config: { stateDir: dir(), port: 8787, listen: '0.0.0.0' },
      broadcast: message => pages?.broadcast(message),
      log: () => {},
    });
    const h = conversationsHarness([]);
    pages = new Pages({
      conversations: h.conversations,
      agentName: () => 'Mose',
      model: () => ({}),
      holder: () => 'none',
      takeover: () => {},
      handBack: () => {},
      sessionActive: () => true,
      settings: domain.settings,
      log: () => {},
    });
    const { ws, received } = socket();
    pages.attach(ws as unknown as WebSocketConnection, 'session');
    const send = (message: object) => ws.onText(JSON.stringify(message));
    send({ t: 'hello', protocol: 1 });
    received.length = 0;
    send({ t: 'settings.get', requestId: 'g1' });
    expect(received).toEqual([
      {
        t: 'settings',
        requestId: 'g1',
        timeZone: hostZone(),
        defaultTimeZone: hostZone(),
        custom: false,
        lanAccess: false,
        lan: { listening: false, urls: [], fixed: true },
        browser: { search: 'duckduckgo' },
      },
    ]);
    received.length = 0;
    send({ t: 'settings.set', requestId: 's1', timeZone: 'Asia/Tokyo' });
    expect(received.map(message => message.t)).toEqual(['settings', 'settings.saved']);
    expect(received[0]).toMatchObject({ timeZone: 'Asia/Tokyo', custom: true });
    expect(received[0]).not.toHaveProperty('requestId');
    received.length = 0;
    send({ t: 'settings.set', requestId: 's2', timeZone: 'Mars/Olympus' });
    send({ t: 'settings.set', requestId: 's3', browser: { search: 'custom', searchUrl: 'https://find.example/' } });
    expect(received).toEqual([
      { t: 'error', code: 'input', message: 'That is not a time zone.', requestId: 's2' },
      {
        t: 'error',
        code: 'input',
        message: 'The search address must contain %s where the search words go.',
        requestId: 's3',
      },
    ]);
    received.length = 0;
    send({ t: 'settings.set', requestId: 's4', browser: { search: 'google', homePage: 'https://news.example/' } });
    expect(received[0]).toMatchObject({
      t: 'settings',
      browser: { search: 'google', homePage: 'https://news.example/' },
    });
    expect(userZone()).toBe('Asia/Tokyo');
    await domain.close();
  });
});

describe('remote access and the public address in settings', () => {
  it('keeps on and the mode in settings.json, the default stored as nothing', () => {
    const file = join(dir(), 'settings.json');
    const user = new UserSettings(file);
    expect(user.remoteAccess()).toEqual({ on: false });
    user.setRemoteAccess({ on: true, mode: 'funnel' });
    expect(new UserSettings(file).remoteAccess()).toEqual({ on: true, mode: 'funnel' });
    user.setRemoteAccess({ on: false });
    expect(JSON.parse(readFileSync(file, 'utf8'))).not.toHaveProperty('remoteAccess');
    writeFileSync(file, JSON.stringify({ remoteAccess: { on: 'yes', mode: 'everyone' } }));
    expect(new UserSettings(file).remoteAccess()).toEqual({ on: false });
  });

  it('shows the state and where the public address comes from, and tells every page when either changes', async () => {
    const sent: ServerMessage[] = [];
    const domain = hostSettings({
      config: { stateDir: dir(), port: 8787, listen: '0.0.0.0' },
      broadcast: message => sent.push(message),
      log: () => {},
      remoteAccess: { unavailable: 'Available when mose runs with pnpm host:docker.' },
    });
    expect(domain.settings.state()).toMatchObject({
      remoteAccess: { state: 'off', unavailable: 'Available when mose runs with pnpm host:docker.' },
    });
    expect(domain.settings.state()).not.toHaveProperty('publicUrl');
    expect(() => domain.remoteAccess?.turnOn()).toThrow(/pnpm host:docker/);
    domain.publicAccess.setRuntime('https://mose.tail1234.ts.net');
    expect(sent.at(-1)).toMatchObject({
      t: 'settings',
      publicUrl: 'https://mose.tail1234.ts.net/',
      publicUrlFrom: 'runtime',
    });
    // Without Remote access wired (tests, or a host that offers none) the pages show no controls.
    const bare = hostSettings({
      config: { stateDir: dir(), port: 8787, listen: '0.0.0.0' },
      broadcast: () => {},
      log: () => {},
    });
    expect(bare.settings.state()).not.toHaveProperty('remoteAccess');
    expect(bare.remoteAccess).toBeUndefined();
    await domain.close();
    await bare.close();
  });
});
