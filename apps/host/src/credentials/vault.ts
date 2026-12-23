// Saved sign-ins (Settings → Passwords, the sign-in card): the agent signs in with them but never reads a password.
// Only the host decrypts one, to hand it to the browser runner for one browser_login (browser/sign-in.ts).
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { CredentialEntry } from '@mose/protocol';
import { getDomain } from 'tldts';
import { hideSecret } from '../shared/redact.ts';

const MAX_ENTRIES = 500;
const MAX_USERNAME = 512;
const MAX_PASSWORD = 1024;
/**
 * How saved passwords are looked for in tool output. One of MIN_ANYWHERE characters or more is hidden wherever it
 * shows, even inside a longer word: that long a string is not ordinary text. A shorter one ("home", "2024") would
 * blank parts of ordinary words and numbers everywhere, so it is hidden only where it stands alone as a token (no
 * letter or digit touching it on either side), which is how it leaks: a form value, a URL's query or path segment, a
 * quoted string. "homepage" and "20240" stay readable; a lone "2024" is still hidden, the price of finding the
 * password. Shorter than MIN_REDACT is not looked for at all (it would hide short words wherever they stand).
 */
const MIN_REDACT = 4;
const MIN_ANYWHERE = 8;

/** A refusal of what the user entered; its message is the page's to show. */
export class VaultRefusal extends Error {}

interface Stored {
  id: string;
  site: string;
  username: string;
  iv: string;
  tag: string;
  secret: string;
  createdAt: string;
  updatedAt: string;
  lastUsedAt?: string;
}

/**
 * The site a sign-in belongs to: the registrable domain of a URL or hostname (accounts.example.com and example.com
 * share one; github.io pages stay apart), or the hostname itself for an IP address or a single-label host.
 * undefined for anything that is not an http(s) URL or a hostname.
 */
export function siteOf(value: string): string | undefined {
  const text = value.trim().toLowerCase();
  if (!text || text.length > 2048) return undefined;
  let host: string;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(text) ? text : `https://${text}`);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    host = url.hostname.replace(/\.$/, '');
  } catch {
    return undefined;
  }
  if (!host || !/^[a-z0-9.:[\]-]+$/.test(host)) return undefined;
  return getDomain(host, { allowPrivateDomains: true }) ?? host;
}

const now = () => new Date().toISOString();
const isText = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max;

/**
 * <stateDir>/credentials.json (0600). Each password is AES-256-GCM encrypted with its own IV, with id and site as
 * additional data so an entry's ciphertext cannot be moved to another site. The key is MOSE_VAULT_KEY (base64, 32
 * bytes) or <stateDir>/vault.key (0600), made on the first save. Without a file (tests) everything stays in memory.
 */
export class CredentialVault {
  readonly file: string | undefined;
  readonly keyFile: string | undefined;
  #entries: Stored[] = [];
  #key: Buffer | undefined;
  readonly #envKey: string | undefined;
  /** Decrypted passwords, for redaction only; filled lazily and on every save. */
  readonly #plain = new Map<string, string>();
  readonly #log: (line: string) => void;

  constructor(
    options: {
      file?: string | undefined;
      keyFile?: string | undefined;
      envKey?: string | undefined;
      log?: (line: string) => void;
    } = {},
  ) {
    this.file = options.file;
    this.keyFile = options.keyFile;
    this.#envKey = options.envKey?.trim() || undefined;
    this.#log = options.log ?? (() => {});
    if (!this.file) return;
    try {
      const value = JSON.parse(readFileSync(this.file, 'utf8')) as { credentials?: unknown };
      if (Array.isArray(value.credentials))
        this.#entries = value.credentials.filter(
          (item): item is Stored =>
            item &&
            ['id', 'site', 'username', 'iv', 'tag', 'secret', 'createdAt', 'updatedAt'].every(
              key => typeof item[key] === 'string',
            ),
        );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        this.#log('[credentials] credentials.json is unreadable; saved sign-ins are unavailable until it is fixed');
    }
  }

  /** Every saved sign-in (or those of one site), by site then username; never a password. */
  list(site?: string): CredentialEntry[] {
    return this.#entries
      .filter(entry => !site || entry.site === site)
      .sort((a, b) => a.site.localeCompare(b.site) || a.username.localeCompare(b.username))
      .map(({ id, site, username, createdAt, updatedAt, lastUsedAt }) => ({
        id,
        site,
        username,
        createdAt,
        updatedAt,
        ...(lastUsedAt ? { lastUsedAt } : {}),
      }));
  }

  get(id: string): CredentialEntry | undefined {
    return this.list().find(entry => entry.id === id);
  }

  /**
   * Adds a sign-in (id absent: site and password required) or changes one (the username, and the password when one
   * is given). Saving the same site and username again replaces that entry's password. Throws VaultRefusal on
   * invalid input.
   */
  save(input: { id?: string | undefined; site?: string | undefined; username: string; password?: string | undefined }) {
    const username = typeof input.username === 'string' ? input.username.trim() : '';
    if (!username || !isText(username, MAX_USERNAME)) throw new VaultRefusal('Enter a username.');
    if (input.password !== undefined && (!isText(input.password, MAX_PASSWORD) || !input.password))
      throw new VaultRefusal('Enter a password.');
    const { entry, site } = this.#target(input.id, input.site, username);
    if (!entry && input.password === undefined) throw new VaultRefusal('Enter a password.');
    const at = now();
    const next: Stored = entry
      ? { ...entry, username, updatedAt: at }
      : {
          id: `cred_${randomBytes(9).toString('base64url')}`,
          site,
          username,
          iv: '',
          tag: '',
          secret: '',
          createdAt: at,
          updatedAt: at,
        };
    if (this.#entries.some(item => item.id !== next.id && item.site === next.site && item.username === next.username))
      throw new VaultRefusal('That website already has a sign-in with this username.');
    if (!entry && this.#entries.length >= MAX_ENTRIES) throw new VaultRefusal('Too many saved sign-ins.');
    if (input.password !== undefined) Object.assign(next, this.#encrypt(next, input.password));
    const entries = entry ? this.#entries.map(item => (item.id === next.id ? next : item)) : [...this.#entries, next];
    this.#write(entries);
    if (input.password !== undefined) this.#plain.set(next.id, input.password);
    return this.get(next.id)!;
  }

  /** The entry a save changes (the one named, or the site's with this username) and its site; a refusal if neither. */
  #target(id: string | undefined, site: string | undefined, username: string) {
    if (id) {
      const entry = this.#entries.find(item => item.id === id);
      if (!entry) throw new VaultRefusal('That saved sign-in no longer exists.');
      return { entry, site: entry.site };
    }
    const named = siteOf(site ?? '');
    if (!named) throw new VaultRefusal('Enter the website, for example example.com.');
    return { entry: this.#entries.find(item => item.site === named && item.username === username), site: named };
  }

  delete(id: string): void {
    if (!this.#entries.some(item => item.id === id)) throw new VaultRefusal('That saved sign-in no longer exists.');
    this.#write(this.#entries.filter(item => item.id !== id));
    this.#plain.delete(id);
  }

  /** The username and password, for the browser runner only; marks the entry used. */
  reveal(id: string): { site: string; username: string; password: string } {
    const entry = this.#entries.find(item => item.id === id);
    if (!entry) throw new Error('Unknown credentialId; call credentials_list for the current ids');
    const password = this.#decrypt(entry);
    this.#plain.set(id, password);
    try {
      this.#write(this.#entries.map(item => (item.id === id ? { ...item, lastUsedAt: now() } : item)));
    } catch {
      // Last used is a convenience; the sign-in still goes ahead.
    }
    return { site: entry.site, username: entry.username, password };
  }

  /** Text with every saved password hidden, as typed or encoded (see MIN_REDACT and MIN_ANYWHERE). */
  redact(text: string): string {
    if (!this.#entries.length || !text) return text;
    let result = text;
    for (const password of this.#passwords())
      result = hideSecret(result, password, { wholeToken: password.length < MIN_ANYWHERE });
    return result;
  }

  #passwords(): string[] {
    const passwords: string[] = [];
    for (const entry of this.#entries) {
      let password = this.#plain.get(entry.id);
      if (password === undefined)
        try {
          password = this.#decrypt(entry);
          this.#plain.set(entry.id, password);
        } catch {
          continue;
        }
      if (password.length >= MIN_REDACT) passwords.push(password);
    }
    // Longest first, so a password that contains another is hidden whole.
    return passwords.sort((a, b) => b.length - a.length);
  }

  #aad(entry: Pick<Stored, 'id' | 'site'>) {
    return Buffer.from(`${entry.id}\n${entry.site}`, 'utf8');
  }

  #encrypt(entry: Pick<Stored, 'id' | 'site'>, password: string): Pick<Stored, 'iv' | 'tag' | 'secret'> {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#keyBytes(true), iv);
    cipher.setAAD(this.#aad(entry));
    const secret = Buffer.concat([cipher.update(password, 'utf8'), cipher.final()]);
    return {
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      secret: secret.toString('base64'),
    };
  }

  #decrypt(entry: Stored): string {
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.#keyBytes(false), Buffer.from(entry.iv, 'base64'));
      decipher.setAAD(this.#aad(entry));
      decipher.setAuthTag(Buffer.from(entry.tag, 'base64'));
      return Buffer.concat([decipher.update(Buffer.from(entry.secret, 'base64')), decipher.final()]).toString('utf8');
    } catch {
      throw new Error(
        'The saved password could not be decrypted (the vault key changed); ask the user to save it again with ui_request type credential',
      );
    }
  }

  #keyBytes(create: boolean): Buffer {
    if (this.#key) return this.#key;
    if (this.#envKey) {
      const key = Buffer.from(this.#envKey, 'base64');
      if (key.length !== 32) throw new Error('MOSE_VAULT_KEY must be 32 bytes in base64');
      this.#key = key;
      return key;
    }
    if (!this.keyFile) {
      this.#key = randomBytes(32);
      return this.#key;
    }
    try {
      const key = Buffer.from(readFileSync(this.keyFile, 'utf8').trim(), 'base64');
      if (key.length !== 32) throw new Error('vault.key is not a 32-byte key');
      this.#key = key;
      return key;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !create) throw error;
    }
    const key = randomBytes(32);
    writePrivate(this.keyFile, `${key.toString('base64')}\n`, true);
    this.#key = key;
    return key;
  }

  #write(entries: Stored[]) {
    if (this.file) writePrivate(this.file, `${JSON.stringify({ version: 1, credentials: entries }, null, 2)}\n`, false);
    this.#entries = entries;
  }
}

/** Atomic 0600 write; exclusive refuses to replace an existing file (the key). */
function writePrivate(file: string, text: string, exclusive: boolean) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  if (exclusive) {
    writeFileSync(file, text, { mode: 0o600, flag: 'wx' });
  } else {
    const temporary = `${file}.${process.pid}.tmp`;
    try {
      writeFileSync(temporary, text, { mode: 0o600 });
      renameSync(temporary, file);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
  }
  try {
    chmodSync(file, 0o600);
  } catch {
    // NTFS uses the user profile ACL.
  }
}
