import type { RemoteAccessMode, RemoteAccessState } from '@mose/protocol';
import type { PublicAccessSource } from '../server/public-url.ts';
import type { RemoteAccessSetting } from '../server/settings.ts';
import { enableLink, lastLine, type Sidecar } from './sidecar.ts';

// Settings → Devices → Remote access: turning it on starts the
// Tailscale sidecar, which needs a sign-in; once signed in the user picks Serve (only their devices) or Funnel (anyone
// with the link), and the host takes https://<the machine's name> as its runtime public address. MOSE_PUBLIC_URL wins:
// while it is set, nothing here runs. On and the mode are saved (settings.json), so a host start brings both back.

export interface RemoteAccessStore {
  remoteAccess(): RemoteAccessSetting;
  setRemoteAccess(value: RemoteAccessSetting): unknown;
}

export interface RemoteAccessOptions {
  /** The tailscale service; absent where there is none (pnpm start), and then `unavailable` says why. */
  sidecar?: Sidecar;
  store: RemoteAccessStore;
  publicAccess: PublicAccessSource;
  log?: (line: string) => void;
  /** How often the status is read while waiting for the sign-in, and once signed in. */
  pollMs?: { waiting: number; connected: number };
  /** Why the controls are off on this host (no Compose project with pnpm start); undefined when they work. */
  unavailable?: string;
}

/** A command the page cannot make now (unavailable here, or not on yet): the page reads the text. */
export class RemoteAccessRefusal extends Error {}

const NOT_HERE = 'Remote access is not available on this host.';

const DEFAULT_POLL = { waiting: 1500, connected: 30_000 };
/** A sign-in link is asked for again this long after the last ask while tailscaled still has none (e.g. restarted). */
const LOGIN_RETRY_MS = 5000;
/** How long tailscaled may take to answer after its container (re)started before that counts as an error. */
const STATUS_GRACE_MS = 20_000;

/** The Tailscale sidecar's state machine. Every change runs in order, one at a time. */
export class RemoteAccess {
  readonly #options: RemoteAccessOptions;
  readonly #side: Sidecar | undefined;
  readonly #log: (line: string) => void;
  readonly #poll: { waiting: number; connected: number };
  #view: RemoteAccessState = { state: 'off' };
  #queue: Promise<void> = Promise.resolve();
  #timer: ReturnType<typeof setTimeout> | undefined;
  #closed = false;
  /** The mode and machine name Serve or Funnel was last applied for; undefined while nothing is shared. */
  #shared: { mode: RemoteAccessMode; dnsName: string } | undefined;
  /** The sidecar address added to the trusted proxies. */
  #proxy: string | undefined;
  #loginAskedAt = Number.NEGATIVE_INFINITY;
  /** Since when `tailscale status` has been failing while the container runs (tailscaled still starting). */
  #statusFailingSince: number | undefined;
  /** A failed share stays failed (with its link) until the user tries again or changes the mode. */
  #shareFailed: { mode: RemoteAccessMode; error: string; adminUrl?: string } | undefined;
  readonly #listeners = new Set<(state: RemoteAccessState) => void>();

  constructor(options: RemoteAccessOptions) {
    this.#options = options;
    this.#side = options.sidecar;
    this.#log = options.log ?? (() => {});
    this.#poll = options.pollMs ?? DEFAULT_POLL;
    const mode = options.store.remoteAccess().mode;
    if (mode) this.#view = { state: 'off', mode };
  }

  /** What Settings shows. */
  state(): RemoteAccessState {
    const unavailable = this.#unavailable();
    return unavailable ? { ...this.#view, unavailable } : this.#view;
  }

  /** Called with the new state whenever it changes; returns the unsubscribe. */
  onChange(fn: (state: RemoteAccessState) => void): () => void {
    this.#listeners.add(fn);
    return () => {
      this.#listeners.delete(fn);
    };
  }

  /** On host start: when it was left on, the container runs again and Serve or Funnel is applied again. */
  start(): Promise<void> {
    if (!this.#options.store.remoteAccess().on || this.#unavailable()) return Promise.resolve();
    this.#log('[tailscale] Remote access was on; starting Tailscale');
    return this.#enqueue(() => this.#bringUp());
  }

  turnOn(): Promise<void> {
    this.#refuseWhenUnavailable();
    const saved = this.#options.store.remoteAccess();
    if (!saved.on) this.#options.store.setRemoteAccess({ ...saved, on: true });
    this.#log('[tailscale] Turning remote access on');
    this.#set({ state: 'starting', ...this.#modeField() });
    return this.#enqueue(() => this.#bringUp());
  }

  /** Stops sharing and the container; the sign-in stays on the volume for next time. */
  turnOff(): Promise<void> {
    const saved = this.#options.store.remoteAccess();
    if (saved.on) this.#options.store.setRemoteAccess({ ...saved, on: false });
    this.#log('[tailscale] Turning remote access off');
    this.#set({ ...this.#view, busy: true });
    return this.#enqueue(async () => {
      this.#stopPolling();
      if (await this.#sidecar.running()) await this.#sidecar.resetShare();
      this.#unshare();
      await this.#sidecar.remove();
      this.#set({ state: 'off', ...this.#modeField() });
    });
  }

  /** Turns off, signs the machine out of Tailscale and removes its state; the next turn-on is a fresh machine. */
  signOut(): Promise<void> {
    this.#options.store.setRemoteAccess({ on: false });
    this.#log('[tailscale] Signing out of Tailscale');
    this.#set({ ...this.#view, busy: true });
    return this.#enqueue(async () => {
      this.#stopPolling();
      if (await this.#sidecar.running()) {
        await this.#sidecar.resetShare();
        const out = await this.#sidecar.logout();
        if (out.code !== 0) this.#log(`[tailscale] logout: ${lastLine(out.stderr) || lastLine(out.stdout)}`);
      }
      this.#unshare();
      await this.#sidecar.forget();
      this.#set({ state: 'off' });
    });
  }

  /** Who may open the page: Serve or Funnel. Again with the same mode is Try again. */
  share(mode: RemoteAccessMode): Promise<void> {
    this.#refuseWhenUnavailable();
    const saved = this.#options.store.remoteAccess();
    if (!saved.on) throw new RemoteAccessRefusal('Turn remote access on first.');
    if (saved.mode !== mode) this.#options.store.setRemoteAccess({ ...saved, mode });
    this.#shareFailed = undefined;
    this.#log(
      `[tailscale] Sharing with ${mode === 'serve' ? 'Serve (your devices)' : 'Funnel (anyone with the link)'}`,
    );
    this.#set({ ...this.#view, mode, busy: true });
    return this.#enqueue(() => this.#tick());
  }

  close() {
    this.#closed = true;
    this.#stopPolling();
  }

  /** The sidecar; only reached while available, which needs one. */
  get #sidecar(): Sidecar {
    if (!this.#side) throw new Error(this.#options.unavailable ?? NOT_HERE);
    return this.#side;
  }

  #unavailable(): string | undefined {
    if (this.#options.publicAccess.kind() === 'env')
      return 'Set by MOSE_PUBLIC_URL on the host; remove it to use Tailscale from here.';
    return this.#options.unavailable ?? (this.#side ? undefined : NOT_HERE);
  }

  #refuseWhenUnavailable() {
    const why = this.#unavailable();
    if (why) throw new RemoteAccessRefusal(why);
  }

  #modeField(): { mode?: RemoteAccessMode } {
    const mode = this.#options.store.remoteAccess().mode;
    return mode ? { mode } : {};
  }

  #enqueue(step: () => Promise<void>): Promise<void> {
    const run = this.#queue.then(async () => {
      if (this.#closed) return;
      try {
        await step();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.#log(`[tailscale] ${message}`);
        this.#unshare();
        this.#set({ state: 'error', ...this.#modeField(), error: message });
        // Still on: try again later (Docker may come back).
        if (this.#options.store.remoteAccess().on) this.#schedule(this.#poll.connected);
      }
    });
    this.#queue = run;
    return run;
  }

  async #bringUp() {
    this.#set({ state: 'starting', ...this.#modeField() });
    await this.#sidecar.ensureRunning();
    this.#restarted();
    await this.#tick();
  }

  /** A (re)started tailscaled: it has no sign-in link yet, and may take a moment to answer. */
  #restarted() {
    this.#loginAskedAt = Number.NEGATIVE_INFINITY;
    this.#statusFailingSince = undefined;
  }

  /** Reads the status and moves on from it: asks for a sign-in, applies the mode, or notices a lost sign-in. */
  async #tick() {
    this.#stopPolling();
    if (this.#closed || !this.#options.store.remoteAccess().on) return;
    let status: Awaited<ReturnType<Sidecar['status']>>;
    try {
      status = await this.#sidecar.status();
      this.#statusFailingSince = undefined;
    } catch (error) {
      // Stopped or removed behind the host's back (or Docker restarted): bring it back. Running but not answering:
      // tailscaled is still starting, for a while.
      if (!(await this.#sidecar.running())) {
        this.#log('[tailscale] The container was not running; starting it again');
        await this.#sidecar.ensureRunning();
        this.#restarted();
      }
      const now = Date.now();
      this.#statusFailingSince ??= now;
      if (now - this.#statusFailingSince > STATUS_GRACE_MS) throw error;
      this.#unshare();
      this.#set({ state: 'starting', ...this.#modeField() });
      this.#schedule(this.#poll.waiting);
      return;
    }
    const mode = this.#options.store.remoteAccess().mode;
    const modeField = mode ? { mode } : {};
    if (status.backendState !== 'Running') this.#unshare();
    switch (status.backendState) {
      case 'NeedsLogin':
        if (status.authUrl) this.#set({ state: 'needs-login', ...modeField, loginUrl: status.authUrl });
        else {
          // A fresh container (or one restarted) has no link until a login is asked for.
          if (Date.now() - this.#loginAskedAt > LOGIN_RETRY_MS) {
            this.#loginAskedAt = Date.now();
            await this.#sidecar.requestLogin();
          }
          this.#set({ state: 'starting', ...modeField });
        }
        this.#schedule(this.#poll.waiting);
        return;
      case 'NeedsMachineAuth':
        this.#set({
          state: 'needs-login',
          ...modeField,
          error: 'Approve mose in the Tailscale admin console, under Machines.',
          adminUrl: 'https://login.tailscale.com/admin/machines',
        });
        this.#schedule(this.#poll.waiting);
        return;
      case 'Stopped':
        // Signed in, but not running (someone ran `tailscale down`): ask to run again.
        if (Date.now() - this.#loginAskedAt > LOGIN_RETRY_MS) {
          this.#loginAskedAt = Date.now();
          await this.#sidecar.requestLogin();
        }
        this.#set({ state: 'starting', ...modeField });
        this.#schedule(this.#poll.waiting);
        return;
      case 'Running':
        break;
      default:
        this.#set({ state: 'starting', ...modeField });
        this.#schedule(this.#poll.waiting);
        return;
    }
    this.#loginAskedAt = Number.NEGATIVE_INFINITY;
    const dnsName = status.dnsName;
    if (!dnsName) {
      this.#set({ state: 'starting', ...modeField });
      this.#schedule(this.#poll.waiting);
      return;
    }
    if (mode && this.#shareFailed?.mode !== mode && (this.#shared?.mode !== mode || this.#shared.dnsName !== dnsName))
      await this.#apply(mode, dnsName);
    else if (this.#shared) await this.#trustSidecar();
    const failed = this.#shareFailed?.mode === mode ? this.#shareFailed : undefined;
    this.#set({
      state: 'connected',
      ...modeField,
      dnsName,
      ...(this.#shared ? { url: `https://${this.#shared.dnsName}/` } : {}),
      ...(failed ? { error: failed.error, ...(failed.adminUrl ? { adminUrl: failed.adminUrl } : {}) } : {}),
    });
    this.#schedule(this.#poll.connected);
  }

  /** Serve or Funnel on for this machine name; the public address follows. A refusal is kept in #shareFailed. */
  async #apply(mode: RemoteAccessMode, dnsName: string) {
    // One at a time: Funnel's config replaces Serve's for port 443 only partly, so start from nothing. The public
    // address stays while switching between the two for the same name, so pages that came in through it stay open.
    await this.#sidecar.resetShare();
    if (this.#shared?.dnsName !== dnsName) this.#unshare();
    const result = await this.#sidecar.share(mode);
    const output = `${result.stdout}\n${result.stderr}`;
    if (result.code !== 0) {
      this.#unshare();
      const adminUrl = enableLink(output);
      const feature = mode === 'funnel' ? 'Funnel' : 'HTTPS';
      const error = adminUrl
        ? `Your tailnet does not allow ${feature} for mose yet. Open the link, allow it, then try again.`
        : `Tailscale could not share the page: ${lastLine(output) || (result.code === null ? 'timed out' : `exit ${result.code}`)}`;
      this.#log(`[tailscale] ${mode} failed: ${lastLine(output) || result.code}`);
      this.#shareFailed = { mode, error, ...(adminUrl ? { adminUrl } : {}) };
      return;
    }
    this.#shared = { mode, dnsName };
    await this.#trustSidecar();
    this.#options.publicAccess.setRuntime(`https://${dnsName}`);
    this.#log(`[tailscale] ${mode === 'serve' ? 'Serve' : 'Funnel'} on: https://${dnsName}/`);
  }

  /**
   * The sidecar's address on the project's network is a trusted proxy, read again on every check while shared: a
   * recreated or restarted container can come back with another address.
   */
  async #trustSidecar() {
    const address = await this.#sidecar.address();
    if (address === this.#proxy) return;
    if (this.#proxy) this.#options.publicAccess.removeTrustedProxy(this.#proxy);
    this.#proxy = address;
    if (address) this.#options.publicAccess.addTrustedProxy(address);
  }

  /** Nothing shared any more: the runtime address and the trusted sidecar go. */
  #unshare() {
    if (this.#shared) this.#options.publicAccess.clearRuntime();
    this.#shared = undefined;
    if (this.#proxy) this.#options.publicAccess.removeTrustedProxy(this.#proxy);
    this.#proxy = undefined;
  }

  #schedule(ms: number) {
    this.#stopPolling();
    if (this.#closed) return;
    this.#timer = setTimeout(() => void this.#enqueue(() => this.#tick()), ms);
    this.#timer.unref?.();
  }

  #stopPolling() {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  #set(next: RemoteAccessState) {
    if (JSON.stringify(next) === JSON.stringify(this.#view)) return;
    this.#view = next;
    const state = this.state();
    for (const fn of this.#listeners) fn(state);
  }
}
