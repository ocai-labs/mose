// The user's general settings (Settings → General and Devices) in <state>/settings.json, 0600 and written atomically:
// only what the user changed is stored, absent means the default. The time zone takes effect at once (shared/time.ts);
// LAN access is applied by server/lan.ts, remote access (on, and who may open the page) by tailscale/remote-access.ts,
// the browser's search engine and home page by browser/policy.ts (the box's second Chromium policy file).
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  BROWSER_DEFAULTS,
  type BrowserChange,
  type BrowserChoice,
  BrowserSettingError,
  mergeBrowser,
  storedBrowser,
} from '../browser/policy.ts';
import { setUserZone, validTimeZone } from '../shared/time.ts';

/** A change the user should read about (the page shows the text): nothing was saved. */
export class SettingsRefusal extends Error {}

/** A data URL of at most this many characters (about 1.5 MB of picture). */
export const MAX_AVATAR = 2_000_000;

/** Settings → Devices → Remote access, kept across restarts: on (absent is off) and who may open the page. */
export interface RemoteAccessSetting {
  on: boolean;
  mode?: 'serve' | 'funnel';
}

interface Saved {
  timeZone?: string;
  avatar?: string;
  lanAccess?: true;
  remoteAccess?: RemoteAccessSetting;
  /** Settings → Browser, only what differs from BROWSER_DEFAULTS. */
  browser?: Partial<BrowserChoice>;
}

/** What settings.set may change; null goes back to the default. */
export interface SettingsChange {
  timeZone?: string | null;
  avatar?: string | null;
  lanAccess?: boolean;
  browser?: BrowserChange;
}

const MAGIC: Record<string, (bytes: Buffer) => boolean> = {
  png: bytes => bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  jpeg: bytes => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff,
  gif: bytes => /^GIF8[79]a$/.test(bytes.subarray(0, 6).toString('latin1')),
  webp: bytes =>
    bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP',
};

/** A base64 data URL of a PNG, JPEG, WebP or GIF whose first bytes match the type it declares. */
export function isAvatar(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > MAX_AVATAR) return false;
  const match = /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  return Boolean(
    match && match[2]!.length % 4 === 0 && MAGIC[match[1]!]!(Buffer.from(match[2]!.slice(0, 16), 'base64')),
  );
}

/**
 * <state>/settings.json. Every change is checked whole before anything is saved; listeners hear each saved change.
 * Without a file (tests) the settings live in memory.
 */
export class UserSettings {
  readonly #file: string | undefined;
  #saved: Saved = {};
  readonly #listeners = new Set<() => void>();

  constructor(file?: string, log: (line: string) => void = () => {}) {
    this.#file = file;
    if (file) this.#load(file, log);
    setUserZone(this.#saved.timeZone);
  }

  #load(file: string, log: (line: string) => void) {
    let value: Record<string, unknown>;
    try {
      value = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        log('[settings] settings.json is unreadable; using defaults');
      return;
    }
    if (validTimeZone(value?.timeZone)) this.#saved.timeZone = value.timeZone;
    else if (value?.timeZone !== undefined) log('[settings] Ignored an invalid time zone');
    if (isAvatar(value?.avatar)) this.#saved.avatar = value.avatar;
    if (value?.lanAccess === true) this.#saved.lanAccess = true;
    const remote = value?.remoteAccess as { on?: unknown; mode?: unknown } | undefined;
    if (typeof remote?.on === 'boolean')
      this.#saved.remoteAccess = {
        on: remote.on,
        ...(remote.mode === 'serve' || remote.mode === 'funnel' ? { mode: remote.mode } : {}),
      };
    const browser = storedBrowser(value?.browser);
    if (browser) this.#saved.browser = browser;
  }

  /** The user's zone, or undefined for the computer's. */
  get timeZone(): string | undefined {
    return this.#saved.timeZone;
  }
  get avatar(): string | undefined {
    return this.#saved.avatar;
  }
  get lanAccess(): boolean {
    return this.#saved.lanAccess === true;
  }
  /** Settings → Browser: the saved search engine and home page, defaults filled in. */
  browser(): BrowserChoice {
    return { ...BROWSER_DEFAULTS, ...this.#saved.browser };
  }

  /** Applies the given fields; throws a SettingsRefusal (and saves nothing) when any of them is invalid. */
  set(change: SettingsChange) {
    if (change.timeZone && !validTimeZone(change.timeZone)) throw new SettingsRefusal('That is not a time zone.');
    if (typeof change.avatar === 'string' && !isAvatar(change.avatar))
      throw new SettingsRefusal('The avatar must be a PNG, JPEG, WebP or GIF image of at most 1.5 MB.');
    const next: Saved = { ...this.#saved };
    if (change.browser !== undefined) {
      let browser: Partial<BrowserChoice>;
      try {
        browser = mergeBrowser(next.browser ?? {}, change.browser);
      } catch (error) {
        if (error instanceof BrowserSettingError) throw new SettingsRefusal(error.message);
        throw error;
      }
      if (Object.keys(browser).length) next.browser = browser;
      else delete next.browser;
    }
    // null (or false) is the default, which is not stored.
    const put = <K extends keyof Saved>(key: K, value: Saved[K] | null | false | undefined) => {
      if (value === undefined) return;
      if (value === null || value === false || value === '') delete next[key];
      else next[key] = value;
    };
    put('timeZone', change.timeZone);
    put('avatar', change.avatar);
    put('lanAccess', change.lanAccess === undefined ? undefined : change.lanAccess || null);
    this.#write(next);
    setUserZone(next.timeZone);
    for (const listener of this.#listeners) listener();
  }

  /** Remote access as saved (tailscale/remote-access.ts keeps it; its own changes reach the pages, not listeners). */
  remoteAccess(): RemoteAccessSetting {
    return { on: false, ...this.#saved.remoteAccess };
  }

  /** Off with no mode (the default) is not stored. */
  setRemoteAccess(value: RemoteAccessSetting) {
    const next: Saved = { ...this.#saved };
    if (value.on || value.mode) next.remoteAccess = { on: value.on, ...(value.mode ? { mode: value.mode } : {}) };
    else delete next.remoteAccess;
    this.#write(next);
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #write(next: Saved) {
    if (this.#file) {
      mkdirSync(dirname(this.#file), { recursive: true, mode: 0o700 });
      const temporary = `${this.#file}.${process.pid}.tmp`;
      writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
      renameSync(temporary, this.#file);
      try {
        chmodSync(this.#file, 0o600);
      } catch {
        /* NTFS uses the profile ACL */
      }
    }
    this.#saved = next;
  }
}
