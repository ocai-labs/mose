// The app's one account: a username and an argon2id password hash, plus the signed-in sessions, in
// <state>/account.json (0600, written atomically). Only a SHA-256 of each session token is stored, so the file alone
// signs nobody in. Sessions slide: one used within its 30 days is extended (at most once an hour, one write).
import { argon2, createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

// OWASP's minimum argon2id profile (19 MiB, 2 passes, 1 lane), stored as a PHC string.
const ARGON = { memory: 19_456, passes: 2, parallelism: 1, tagLength: 32 };
const DAY_MS = 86_400_000;
const REFRESH_AFTER_MS = 3_600_000;
export const SESSION_DAYS = 30;
const MAX_SESSIONS = 50;

interface StoredSession {
  id: string;
  tokenHash: string;
  /** The browser's User-Agent when it signed in (cut to 300 characters), for Settings → Devices. */
  userAgent?: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
}
interface Saved {
  version: 1;
  username: string;
  passwordHash: string;
  createdAt: string;
  sessions: StoredSession[];
}
/** A session as Settings → Devices lists it: never its token hash. */
export type SessionSummary = Omit<StoredSession, 'tokenHash'>;
export interface IssuedSession {
  token: string;
  sessionId: string;
  maxAgeSeconds: number;
  /** ISO; when it ends unless used before (use slides it forward). */
  expiresAt: string;
}
export interface AuthenticatedSession {
  sessionId: string;
  username: string;
  /** The expiry was just extended: send the cookie again with the new Max-Age. */
  refreshed: boolean;
}

function derive(password: string, salt: Buffer, params = ARGON): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    argon2('argon2id', { message: password, nonce: salt, ...params }, (error, key) =>
      error ? reject(error) : resolve(key),
    ),
  );
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt);
  const { memory, passes, parallelism } = ARGON;
  return `$argon2id$v=19$m=${memory},t=${passes},p=${parallelism}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const match = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([\w-]+)\$([\w-]+)$/.exec(stored);
  if (!match || password.length > 256) return false;
  const expected = Buffer.from(match[5]!, 'base64url');
  try {
    const key = await derive(password, Buffer.from(match[4]!, 'base64url'), {
      memory: Number(match[1]),
      passes: Number(match[2]),
      parallelism: Number(match[3]),
      tagLength: expected.length,
    });
    return timingSafeEqual(key, expected);
  } catch {
    return false;
  }
}

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
const validToken = (token: unknown): token is string => typeof token === 'string' && /^[\w-]{32,128}$/.test(token);

/** Removes the account and every session, so the page offers "create account" again (pnpm account:reset). */
export function resetAccountFile(file: string): boolean {
  const existed = existsSync(file);
  rmSync(file, { force: true });
  return existed;
}

/**
 * One account per install. The file is read on every check, so removing it from outside (an account reset) takes
 * effect on a running host. Without a file (tests) it lives in memory.
 */
export class Accounts {
  readonly #file: string | undefined;
  #memory: Saved | undefined;
  readonly #now: () => Date;
  readonly #sessionMs: number;
  // Spent on unknown usernames so a miss takes as long as a wrong password.
  #dummyHash: Promise<string> | undefined;

  constructor(file?: string, options: { now?: () => Date; sessionDays?: number } = {}) {
    this.#file = file;
    this.#now = options.now ?? (() => new Date());
    this.#sessionMs = (options.sessionDays ?? SESSION_DAYS) * DAY_MS;
  }

  get sessionMaxAgeSeconds() {
    return Math.floor(this.#sessionMs / 1000);
  }

  /** undefined: no account. null: a file that cannot be read, which never reopens setup to whoever comes first. */
  #load(): Saved | undefined | null {
    if (!this.#file) return this.#memory;
    let text: string;
    try {
      text = readFileSync(this.#file, 'utf8');
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : null;
    }
    try {
      const saved = JSON.parse(text) as Saved;
      if (
        typeof saved?.username !== 'string' ||
        typeof saved.passwordHash !== 'string' ||
        !Array.isArray(saved.sessions)
      )
        return null;
      return saved;
    } catch {
      return null;
    }
  }

  #save(saved: Saved) {
    const now = this.#now().toISOString();
    saved.sessions = saved.sessions
      .filter(session => session.expiresAt > now)
      .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))
      .slice(0, MAX_SESSIONS);
    if (!this.#file) {
      this.#memory = structuredClone(saved);
      return;
    }
    mkdirSync(dirname(this.#file), { recursive: true, mode: 0o700 });
    const temporary = `${this.#file}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(saved, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, this.#file);
    try {
      chmodSync(this.#file, 0o600);
    } catch {
      /* NTFS uses the profile ACL */
    }
  }

  exists(): boolean {
    return this.#load() !== undefined;
  }

  /** Creates the account and signs this client in; undefined when one exists (it is made once). */
  async create(username: string, password: string, userAgent?: string): Promise<IssuedSession | undefined> {
    if (this.#load() !== undefined) return undefined;
    const passwordHash = await hashPassword(password);
    if (this.#load() !== undefined) return undefined;
    this.#save({ version: 1, username, passwordHash, createdAt: this.#now().toISOString(), sessions: [] });
    return this.#issue(userAgent);
  }

  async login(username: string, password: string, userAgent?: string): Promise<IssuedSession | undefined> {
    const account = this.#load();
    if (!account || account.username !== username) {
      this.#dummyHash ??= hashPassword(randomBytes(16).toString('hex'));
      await verifyPassword(password, await this.#dummyHash);
      return undefined;
    }
    if (!(await verifyPassword(password, account.passwordHash))) return undefined;
    return this.#issue(userAgent);
  }

  #issue(userAgent: string | undefined): IssuedSession {
    const account = this.#load();
    if (!account) throw new Error('No account');
    const token = randomBytes(32).toString('base64url');
    const now = this.#now();
    // Kept here: #save sorts the list, newest first.
    const session: StoredSession = {
      id: randomUUID(),
      tokenHash: hashToken(token),
      ...(userAgent?.trim() ? { userAgent: userAgent.trim().slice(0, 300) } : {}),
      createdAt: now.toISOString(),
      lastSeenAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + this.#sessionMs).toISOString(),
    };
    account.sessions.push(session);
    this.#save(account);
    return { token, sessionId: session.id, maxAgeSeconds: this.sessionMaxAgeSeconds, expiresAt: session.expiresAt };
  }

  /** The session behind a token, extended when it was last extended over an hour ago. */
  authenticate(token: unknown): AuthenticatedSession | undefined {
    const account = this.#load();
    if (!account || !validToken(token)) return undefined;
    const hash = hashToken(token);
    const now = this.#now();
    const session = account.sessions.find(item => item.tokenHash === hash && item.expiresAt > now.toISOString());
    if (!session) return undefined;
    const refreshed = now.getTime() - Date.parse(session.lastSeenAt) > REFRESH_AFTER_MS;
    if (refreshed) {
      session.lastSeenAt = now.toISOString();
      session.expiresAt = new Date(now.getTime() + this.#sessionMs).toISOString();
      this.#save(account);
    }
    return { sessionId: session.id, username: account.username, refreshed };
  }

  /** Still signed in, without extending it (an open socket is not new use). */
  isActive(sessionId: string): boolean {
    const now = this.#now().toISOString();
    return this.#load()?.sessions.some(session => session.id === sessionId && session.expiresAt > now) ?? false;
  }

  /** The sessions still signed in, most recently used first. */
  sessions(): SessionSummary[] {
    const now = this.#now().toISOString();
    return (this.#load()?.sessions ?? [])
      .filter(session => session.expiresAt > now)
      .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))
      .map(({ tokenHash: _hash, ...session }) => session);
  }

  /**
   * Changes the password when `current` is right, and signs every session but `keep` out. Returns the sessions signed
   * out; undefined for a wrong password (or a password changed by someone else meanwhile).
   */
  async changePassword(keep: string, current: string, next: string): Promise<string[] | undefined> {
    const account = this.#load();
    if (!account || !(await verifyPassword(current, account.passwordHash))) return undefined;
    const passwordHash = await hashPassword(next);
    const latest = this.#load();
    if (!latest || latest.passwordHash !== account.passwordHash) return undefined;
    const others = latest.sessions.filter(session => session.id !== keep).map(session => session.id);
    latest.passwordHash = passwordHash;
    latest.sessions = latest.sessions.filter(session => session.id === keep);
    this.#save(latest);
    return others;
  }

  /** Signs one session out; false when there is no such session. */
  revoke(sessionId: string): boolean {
    const account = this.#load();
    if (!account) return false;
    const before = account.sessions.length;
    account.sessions = account.sessions.filter(session => session.id !== sessionId);
    if (account.sessions.length === before) return false;
    this.#save(account);
    return true;
  }
}
