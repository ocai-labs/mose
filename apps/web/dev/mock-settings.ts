// Settings (general, usage, passwords, connectors, remote access) on the mock host (mock-domains.ts); AI services are
// mock-services.ts. Every page works: the settings follow hello and are broadcast on each change, passwords and custom
// MCP servers keep their lists, and remote access walks through Tailscale's states on timers (turn on: starting, then
// a sign-in link; about 8 seconds later it is signed in). Fictional data only. Dev only.
import { randomUUID } from 'node:crypto';
import {
  type ClientMessageOf,
  type Connector,
  type CredentialEntry,
  MAX_CONNECTORS,
  type PlanLimits,
  type ServerMessage,
  type SettingsState,
  type TokenTotals,
  type UsageByUse,
} from '@mose/protocol';
import { broadcast, type Client } from './mock-chat.ts';
import { chatgptSignedIn } from './mock-chatgpt.ts';
import type { MockDomain } from './mock-domains.ts';

const now = () => new Date().toISOString();

const state: SettingsState = {
  timeZone: 'Asia/Shanghai',
  defaultTimeZone: 'Asia/Shanghai',
  custom: false,
  lanAccess: false,
  lan: { listening: false, urls: [] },
  remoteAccess: { state: 'off' },
  browser: { search: 'duckduckgo' },
};

const settingsMessage = (requestId?: string): ServerMessage => ({
  t: 'settings',
  ...state,
  ...(requestId ? { requestId } : {}),
});
const changed = () => broadcast(settingsMessage());
const refuse = (client: Client, message: string, requestId: string) =>
  client.send({ t: 'error', code: 'input', message, requestId });

function validZone(zone: string) {
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

type Change = ClientMessageOf<'settings.set'>;

/** Turning LAN access on: the host listens on the network addresses a moment later. */
function setLan(on: boolean) {
  state.lanAccess = on;
  state.lan = { listening: false, urls: [] };
  if (on)
    setTimeout(() => {
      state.lan = { listening: true, urls: ['http://192.168.1.23:8787/', 'http://10.0.0.5:8787/'] };
      changed();
    }, 800);
}

/** Why the browser change is refused, or undefined once it is saved (the browser takes it when the agent is idle). */
function setBrowser({ search, searchUrl, homePage }: NonNullable<Change['browser']>): string | undefined {
  if (searchUrl !== undefined && !/^https?:\/\/.+%s/.test(searchUrl))
    return 'The search address needs %s and must start with https://.';
  if (homePage && !/^https?:\/\//.test(homePage)) return 'The home page must start with http:// or https://.';
  const next = { ...state.browser!, ...(search ? { search } : {}), ...(searchUrl ? { searchUrl } : {}) };
  if (homePage === null) delete next.homePage;
  else if (homePage) next.homePage = homePage;
  state.browser = { ...next, pending: true };
  setTimeout(() => {
    state.browser = { ...state.browser!, pending: false };
    changed();
  }, 4000);
}

/** settings.set: only the fields given change; the host checks the zone and the addresses. */
function settingsSet(client: Client, message: Change) {
  const zone = message.timeZone;
  if (zone && !validZone(zone)) return refuse(client, 'That is not a time zone.', message.requestId);
  if (zone !== undefined) {
    state.timeZone = zone ?? state.defaultTimeZone;
    state.custom = zone !== null;
  }
  if (message.avatar !== undefined) {
    if (message.avatar !== null && !/^data:image\/(png|jpeg|webp|gif);base64,/.test(message.avatar))
      return refuse(client, 'The avatar must be a PNG, JPEG, WebP or GIF image.', message.requestId);
    if (message.avatar === null) delete state.avatar;
    else state.avatar = message.avatar;
  }
  if (message.lanAccess !== undefined) setLan(message.lanAccess);
  const refused = message.browser && setBrowser(message.browser);
  if (refused) return refuse(client, refused, message.requestId);
  client.send({ t: 'settings.saved', requestId: message.requestId });
  changed();
}

// Remote access ----------------------------------------------------------------------------------------------------

const DNS_NAME = 'mose.tail1234.ts.net';
let remoteTimers: ReturnType<typeof setTimeout>[] = [];
function remote(next: NonNullable<SettingsState['remoteAccess']>) {
  state.remoteAccess = next;
  changed();
}
function later(ms: number, step: () => void) {
  remoteTimers.push(setTimeout(step, ms));
}
function stopRemote() {
  for (const timer of remoteTimers) clearTimeout(timer);
  remoteTimers = [];
}

function remoteCommand(client: Client, message: { t: string; requestId: string }) {
  stopRemote();
  const mode = state.remoteAccess?.mode;
  if (message.t === 'remoteAccess.turnOn') {
    remote({ state: 'starting', busy: true, ...(mode ? { mode } : {}) });
    later(1200, () => remote({ state: 'needs-login', loginUrl: 'https://login.tailscale.com/a/1a2b3c' }));
    later(9000, () =>
      remote({
        state: 'connected',
        dnsName: DNS_NAME,
        ...(mode ? { mode, url: `https://${DNS_NAME}/` } : {}),
      }),
    );
  } else if (message.t === 'remoteAccess.turnOff') remote({ state: 'off', ...(mode ? { mode } : {}) });
  else remote({ state: 'off' });
  client.send({ t: 'settings.saved', requestId: message.requestId });
}

function remoteShare(client: Client, message: ClientMessageOf<'remoteAccess.share'>) {
  if (state.remoteAccess?.state !== 'connected')
    return refuse(client, 'Sign in to Tailscale first.', message.requestId);
  stopRemote();
  remote({ state: 'connected', dnsName: DNS_NAME, mode: message.mode, busy: true });
  later(800, () => remote({ state: 'connected', dnsName: DNS_NAME, mode: message.mode, url: `https://${DNS_NAME}/` }));
  client.send({ t: 'settings.saved', requestId: message.requestId });
}

// Usage -----------------------------------------------------------------------------------------------------------

/** The signed-in mock ChatGPT plan's limits: the 5-hour window most of the way used, the week barely started. */
const planLimits = (now = Date.now()): PlanLimits => ({
  planType: 'plus',
  primary: { usedPercent: 76, windowMinutes: 300, resetsAt: Math.round(now / 1000) + 95 * 60 },
  secondary: { usedPercent: 18, windowMinutes: 10_080, resetsAt: Math.round(now / 1000) + 4 * 86_400 },
  credits: { hasCredits: false, unlimited: false },
  updatedAt: new Date(now).toISOString(),
});

const totals = (input: number, cached: number, output: number, reasoning: number, turns: number): TokenTotals => ({
  input,
  cached,
  output,
  reasoning,
  turns,
});

/** A window of usage by use: chat on ChatGPT, the browser agent and background work on the Gateway, dictation on
 * ChatGPT; `scale` grows it from 5 hours to 7 days, and only the 7 days still hold unclassified rows. */
const byUseWindow = (scale: number, unclassified = false): UsageByUse => {
  const chat = totals(150_000 * scale, 128_000 * scale, 8_100 * scale, 1_900 * scale, 11 * scale);
  const sol = totals(120_000 * scale, 104_000 * scale, 6_300 * scale, 1_500 * scale, 9 * scale);
  const luna = totals(30_000 * scale, 24_000 * scale, 1_800 * scale, 400 * scale, 2 * scale);
  const browser = totals(28_000 * scale, 19_000 * scale, 1_200 * scale, 200 * scale, 2 * scale);
  const background = totals(6_300 * scale, 4_200 * scale, 540 * scale, 20 * scale, 1 * scale);
  return {
    chat: {
      ...chat,
      models: [
        { ...sol, service: 'chatgpt', preset: 'chatgpt', model: 'gpt-6.2-sol' },
        { ...luna, service: 'chatgpt', preset: 'chatgpt', model: 'gpt-5.6-luna' },
      ],
    },
    browser: { ...browser, models: [{ ...browser, service: 's-mock', preset: 'gateway', model: 'openai/gpt-5' }] },
    background: {
      ...background,
      // A service since removed keeps only its id.
      models: [{ ...background, service: 's-gone', model: 'deepseek/deepseek-v4.1-flash' }],
    },
    unclassified: unclassified ? totals(41_000, 30_000, 2_100, 300, 4) : totals(0, 0, 0, 0, 0),
    stt: {
      ms: 95_000 * scale,
      count: 6 * scale,
      models: [
        { service: 'chatgpt', preset: 'chatgpt', model: 'chatgpt-dictation', ms: 95_000 * scale, count: 6 * scale },
      ],
    },
  };
};

// Passwords --------------------------------------------------------------------------------------------------------

const credentials: CredentialEntry[] = [
  {
    id: 'cred_1',
    site: 'example.com',
    username: 'alice@mail.test',
    createdAt: '2026-11-01T10:00:00.000Z',
    updatedAt: '2026-11-01T10:00:00.000Z',
    lastUsedAt: '2026-12-05T08:30:00.000Z',
  },
  {
    id: 'cred_2',
    site: 'shop.test',
    username: 'bob@mail.test',
    createdAt: '2026-11-12T16:20:00.000Z',
    updatedAt: '2026-11-20T09:00:00.000Z',
  },
];
const listing = (requestId: string): ServerMessage => ({
  t: 'credentials.listing',
  requestId,
  credentials: [...credentials].sort((a, b) => a.site.localeCompare(b.site) || a.username.localeCompare(b.username)),
});

function credentialSave(client: Client, message: ClientMessageOf<'credentials.save'>) {
  const username = message.username.trim();
  if (!username) return refuse(client, 'Enter a username.', message.requestId);
  if (message.id) {
    const entry = credentials.find(item => item.id === message.id);
    if (!entry) return refuse(client, 'This login no longer exists.', message.requestId);
    Object.assign(entry, { username, updatedAt: now() });
    return client.send(listing(message.requestId));
  }
  const site =
    message.site
      ?.trim()
      .replace(/^https?:\/\//, '')
      .split('/')[0] ?? '';
  if (!site.includes('.'))
    return refuse(client, 'That is not a site. Enter its address, like example.com.', message.requestId);
  if (!message.password) return refuse(client, 'Enter a password.', message.requestId);
  credentials.push({ id: `cred_${randomUUID().slice(0, 8)}`, site, username, createdAt: now(), updatedAt: now() });
  client.send(listing(message.requestId));
}

// Connectors -------------------------------------------------------------------------------------------------------

const servers: Connector[] = [
  {
    id: 'custom_notion',
    name: 'Notion',
    state: 'working',
    detail: 'mcp.notion.com',
    description: 'Pages and databases.',
  },
  { id: 'custom_linear', name: 'Linear', state: 'off', detail: 'mcp.linear.app' },
  { id: 'custom_home', name: 'Home Assistant', state: 'error', detail: 'handshake failed' },
];
const connectorsState = (requestId: string): ServerMessage => ({
  t: 'connectors.state',
  requestId,
  servers,
  updatedAt: now(),
});

function addServer(client: Client, message: ClientMessageOf<'connectors.addServer'>) {
  let url: URL;
  try {
    url = new URL(message.url);
  } catch {
    return refuse(client, 'That is not a web address.', message.requestId);
  }
  if (url.protocol !== 'https:')
    return refuse(client, 'The server address must start with https://.', message.requestId);
  if (servers.length >= MAX_CONNECTORS)
    return refuse(client, `At most ${MAX_CONNECTORS} connectors.`, message.requestId);
  const server: Connector = { id: `custom_${randomUUID().slice(0, 8)}`, name: message.name.trim(), state: 'starting' };
  servers.push(server);
  // A host with "fail" in it never answers.
  setTimeout(() => {
    Object.assign(
      server,
      url.hostname.includes('fail')
        ? { state: 'error', detail: 'the server did not answer' }
        : { state: 'working', detail: url.hostname },
    );
  }, 2500);
  setTimeout(() => client.send(connectorsState(message.requestId)), 600);
}

function serverOf(client: Client, id: string, requestId: string) {
  const server = servers.find(item => item.id === id);
  if (!server) refuse(client, 'This connector no longer exists.', requestId);
  return server;
}

export const settings: MockDomain = {
  hello: client => client.send(settingsMessage()),
  handlers: {
    'settings.get': (client, message) => client.send(settingsMessage(message.requestId)),
    'settings.set': settingsSet,
    'usage.get': (client, message) =>
      client.send({
        t: 'usage',
        requestId: message.requestId,
        tokens: {
          last5h: totals(184_300, 151_200, 9_840, 2_120, 14),
          today: totals(612_900, 498_400, 31_270, 7_910, 47),
          last7d: totals(4_560_000, 3_720_000, 228_400, 61_300, 352),
        },
        byUse: { last5h: byUseWindow(1), today: byUseWindow(3), last7d: byUseWindow(24, true) },
        ...(chatgptSignedIn() ? { limits: planLimits() } : {}),
      }),
    'credentials.list': (client, message) => client.send(listing(message.requestId)),
    'credentials.save': credentialSave,
    'credentials.delete': (client, message) => {
      const index = credentials.findIndex(item => item.id === message.id);
      if (index < 0) return refuse(client, 'This login no longer exists.', message.requestId);
      credentials.splice(index, 1);
      client.send(listing(message.requestId));
    },
    'connectors.get': (client, message) => client.send(connectorsState(message.requestId)),
    'connectors.addServer': addServer,
    'connectors.setEnabled': (client, message) => {
      const server = serverOf(client, message.id, message.requestId);
      if (!server) return;
      server.state = message.enabled ? 'starting' : 'off';
      if (message.enabled) setTimeout(() => Object.assign(server, { state: 'working' }), 1500);
      client.send(connectorsState(message.requestId));
    },
    'connectors.removeServer': (client, message) => {
      const server = serverOf(client, message.id, message.requestId);
      if (!server) return;
      servers.splice(servers.indexOf(server), 1);
      client.send(connectorsState(message.requestId));
    },
    'remoteAccess.turnOn': remoteCommand,
    'remoteAccess.turnOff': remoteCommand,
    'remoteAccess.signOut': remoteCommand,
    'remoteAccess.share': remoteShare,
  },
};
