// The rest of Settings put together for the host (app.ts): the general settings (settings.ts), LAN access (lan.ts),
// the public address (public-url.ts) and Remote access (tailscale/remote-access.ts), the custom MCP servers
// (connectors/) and dictation's /voice socket (voice.ts, on the speech input service Settings → AI services picked).
// Pages ask through `settings`, `remoteAccess` and `connectors`; every change reaches every page as `settings`.
import type http from 'node:http';
import { join } from 'node:path';
import type { ClientMessageOf, ServerMessage, SettingsState } from '@mose/protocol';
import { type BrowserPolicyBox, syncBrowserSettings } from '../browser/policy.ts';
import type { HostConfig } from '../config.ts';
import { Connectors, type McpConnect } from '../connectors/connectors.ts';
import { ConnectorSettings } from '../connectors/settings.ts';
import type { Providers } from '../model/providers.ts';
import type { UsageLog } from '../model/usage.ts';
import type { Redactor } from '../shared/redact.ts';
import { hostZone, userZone } from '../shared/time.ts';
import { RemoteAccess } from '../tailscale/remote-access.ts';
import type { Sidecar } from '../tailscale/sidecar.ts';
import type { Accounts } from './accounts.ts';
import { ApplyWhenIdle } from './apply-when-idle.ts';
import { LanAccess } from './lan.ts';
import { type PublicAccess, PublicAccessSource } from './public-url.ts';
import { UserSettings } from './settings.ts';
import { VoiceBridge } from './voice.ts';

/** What settings.set carries. */
export type SettingsSetMessage = Omit<ClientMessageOf<'settings.set'>, 't' | 'requestId'>;

export interface HostSettingsOptions {
  /** Where the settings are kept (stateDir), and where the host listens (port, listen). */
  config: Pick<HostConfig, 'stateDir' | 'port' | 'listen'> & Partial<Pick<HostConfig, 'lanHosts'>>;
  broadcast(message: ServerMessage): void;
  log(line: string): void;
  /** The MCP client (tests pass a fake). */
  connect?: McpConnect;
  /** Settings → AI services: speech input's service for /voice, and the ChatGPT sign-in (its state reaches every page,
   * its tokens are hidden, and its dictation transcribes). */
  providers?: Pick<Providers, 'sttService' | 'chatgpt'> | undefined;
  /** Settings → Usage, where each transcribed utterance's audio is counted. */
  usage?: Pick<UsageLog, 'speech'>;
  /** Hides the ChatGPT sign-in's tokens from what the model and pages see. */
  redactor?: Pick<Redactor, 'add'>;
  /** Who is signed in, for /voice; without it every /voice socket closes within a minute. */
  accounts?: Pick<Accounts, 'isActive'>;
  /** MOSE_PUBLIC_URL (public-url.ts); without it the public address is Remote access's while it shares the page. */
  publicAccess?: PublicAccess;
  /** Settings → Devices → Remote access: the Tailscale sidecar, or why this host cannot run it. Absent (tests): the
   * pages show no Remote access controls. */
  remoteAccess?: { sidecar: Sidecar } | { unavailable: string };
  /** Settings → Browser reaches the box's Chromium (browser/policy.ts); without it (tests) the choice is only saved. */
  browserBox?: BrowserPolicyBox;
  /** Why the agent is not idle now (a turn, a scheduled run due soon, a takeover); the browser restarts once it is.
   * Never called while the host is being put together. */
  busy?: () => string | undefined;
}

export interface HostSettings {
  /** settings.get and settings.set (a SettingsRefusal is for the page to read). */
  settings: { state(): SettingsState; set(change: SettingsSetMessage): void };
  connectors: Connectors;
  /** /voice: dictation's audio, turned into text by speech input's service. Closed before the listener. */
  dictation: VoiceBridge;
  /** The page's public address now (the HTTP server reads it per request). */
  publicAccess: PublicAccessSource;
  /** Settings → Devices → Remote access (remoteAccess.*); absent when this host offers none. */
  remoteAccess: RemoteAccess | undefined;
  /** A LAN Host name the page may use now (with LAN access on). */
  hostOk(host: string | undefined): boolean;
  /** The host's listener: LAN access moves it, and the saved choice applies once it first listens. */
  attach(server: http.Server): void;
  close(): Promise<void>;
}

/**
 * The page's public address (MOSE_PUBLIC_URL, else Remote access's while it shares the page) and Remote access, which
 * keeps its on and mode in settings.json. state: their part of the settings view; onChange: either changed.
 */
function remoteSettings(options: HostSettingsOptions, user: UserSettings) {
  const { log } = options;
  const publicAccess = new PublicAccessSource(options.publicAccess);
  const logPublic = (access: PublicAccess | undefined) =>
    log(
      access
        ? `[public] Public address ${access.url}; proxies trusted for X-Forwarded-Proto: loopback${[...access.trustedProxies].map(address => `, ${address}`).join('')}`
        : '[public] No public address',
    );
  if (options.publicAccess) logPublic(options.publicAccess);
  publicAccess.onChange(logPublic);
  const remote = options.remoteAccess;
  const remoteAccess = remote ? new RemoteAccess({ store: user, publicAccess, log, ...remote }) : undefined;
  return {
    publicAccess,
    remoteAccess,
    state: (): Pick<SettingsState, 'publicUrl' | 'publicUrlFrom' | 'remoteAccess'> => {
      const access = publicAccess.current();
      const from = publicAccess.kind();
      return {
        ...(access ? { publicUrl: access.url, ...(from ? { publicUrlFrom: from } : {}) } : {}),
        ...(remoteAccess ? { remoteAccess: remoteAccess.state() } : {}),
      };
    },
    onChange(fn: () => void) {
      remoteAccess?.onChange(fn);
      publicAccess.onChange(fn);
    },
  };
}

export function hostSettings(options: HostSettingsOptions): HostSettings {
  const { config, log } = options;
  const user = new UserSettings(join(config.stateDir, 'settings.json'), log);
  const remote = remoteSettings(options, user);
  // Settings → Browser: saved, then written into the box; "Applies when the agent is idle" until Chromium restarts.
  let browserPending = false;
  const { publicAccess, remoteAccess } = remote;
  const state = (): SettingsState => ({
    timeZone: userZone(),
    defaultTimeZone: hostZone(),
    custom: user.timeZone !== undefined,
    ...(user.avatar ? { avatar: user.avatar } : {}),
    lanAccess: user.lanAccess,
    lan: lan.state(),
    ...remote.state(),
    browser: { ...user.browser(), ...(browserPending ? { pending: true } : {}) },
  });
  const broadcast = () => options.broadcast({ t: 'settings', ...state() });
  remote.onChange(broadcast);
  const lan: LanAccess = new LanAccess({
    port: config.port,
    listen: config.listen,
    fixedHosts: config.lanHosts ?? [],
    log,
    changed: () => {
      // Turning it on failed: the switch goes back off, and the pages read why.
      if (user.lanAccess && lan.offered && !lan.listening && lan.state().error) user.set({ lanAccess: false });
      else broadcast();
    },
  });
  user.subscribe(() => {
    void lan.apply(user.lanAccess);
    broadcast();
  });
  const browser = browserSettings(options, user, pending => {
    browserPending = pending;
    broadcast();
  });

  const connectors = new Connectors({
    settings: new ConnectorSettings(join(config.stateDir, 'connectors.json'), log),
    ...(options.connect ? { connect: options.connect } : {}),
    log,
  });
  connectors.start();

  // Settings → AI services → ChatGPT: its tokens kept out of what the model and pages see, its state sent to every page.
  const chatgpt = options.providers?.chatgpt;
  if (options.redactor) chatgpt?.share(options.redactor, options.broadcast);
  // Dictation: speech input's service, looked up at each utterance; the ChatGPT sign-in's dictation uses its session.
  const dictation = new VoiceBridge({
    service: () => options.providers?.sttService(),
    sessionActive: sessionId => options.accounts?.isActive(sessionId) ?? false,
    transcribed: (service, ms) => options.usage?.speech({ service: service.id, model: service.model, ms }),
    ...(chatgpt ? { chatgpt: chatgpt.session } : {}),
    log,
  });

  return {
    settings: {
      state,
      set: ({ timeZone, avatar, lanAccess, browser }) => {
        user.set({
          ...(timeZone !== undefined ? { timeZone } : {}),
          ...(avatar !== undefined ? { avatar } : {}),
          ...(lanAccess !== undefined ? { lanAccess } : {}),
          ...(browser !== undefined ? { browser } : {}),
        });
      },
    },
    publicAccess,
    remoteAccess,
    connectors,
    dictation,
    hostOk: host => lan.hostOk(host),
    attach: server => {
      lan.attach(server);
      server.once('listening', () => {
        if (user.lanAccess) void lan.apply(true);
        // Left on: the sidecar runs again (it may already) and Serve or Funnel is applied again.
        void remoteAccess?.start();
      });
    },
    close: () => {
      // The tailscale service keeps running (it comes back with Docker); the next start shares the page again.
      remoteAccess?.close();
      browser?.close();
      dictation.close();
      return connectors.close();
    },
  };
}

/**
 * The box's Chromium on the saved browser settings (browser/policy.ts): the policy written at the start and on each
 * change, and a restart once the agent is idle. `pending` follows the wait. Undefined without a box.
 */
function browserSettings(options: HostSettingsOptions, user: UserSettings, pending: (on: boolean) => void) {
  const { browserBox: box, log } = options;
  if (!box) return undefined;
  const idle = new ApplyWhenIdle({
    busy: () => options.busy?.(),
    restarts: { browser: () => box.restart() },
    log,
  });
  const sync = syncBrowserSettings({
    settings: {
      browser: () => user.browser(),
      subscribe: listener => user.subscribe(listener),
      setBrowserPending: pending,
    },
    box,
    idle,
    log,
  });
  void sync.sync();
  return {
    close() {
      sync.close();
      idle.close();
    },
  };
}
