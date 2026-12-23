// The sign-in API under /api/auth/ (packages/protocol auth.ts) and the session check every other request, /ws and
// /vnc go through. The page holds an HttpOnly, SameSite=Strict cookie, named __Host-mose_session when the request came
// over HTTPS (a TLS socket, X-Forwarded-Proto: https from a loopback proxy, or the public address: isHttps). An app (`client: "app"` at sign-in)
// gets the token itself and sends `Authorization: Bearer <token>`; both are the same sessions in Accounts. Bodies are
// JSON only, so a cross-site form cannot post them, and a state-changing request whose Origin is not the page's own is
// refused. The account is set up only from this computer, and sign-ins from other machines back off after wrong
// passwords (login-backoff.ts).
import type http from 'node:http';
import { isIP } from 'node:net';
import type { TLSSocket } from 'node:tls';
import {
  type AppSignIn,
  type AuthStatus,
  ChangePasswordBodySchema,
  LoginBodySchema,
  type SessionsList,
} from '@mose/protocol';
import type { Accounts, AuthenticatedSession } from './accounts.ts';
import { isLoopback } from './lan.ts';
import type { LoginBackoff } from './login-backoff.ts';
import { type PublicAccess, peerAddress } from './public-url.ts';
import { localHost } from './static.ts';

export const SESSION_COOKIE = 'mose_session';
export const SECURE_SESSION_COOKIE = '__Host-mose_session';
const MAX_BODY = 16 * 1024;

const firstHeader = (value: string | string[] | undefined) =>
  (Array.isArray(value) ? value[0] : value)?.split(',')[0]?.trim().toLowerCase();

/** The proto= of the first hop in an RFC 7239 Forwarded header. */
export function forwardedProto(header: string | string[] | undefined): string | undefined {
  for (const pair of firstHeader(header)?.split(';') ?? []) {
    const at = pair.indexOf('=');
    if (at > 0 && pair.slice(0, at).trim() === 'proto')
      return pair
        .slice(at + 1)
        .trim()
        .replace(/^"|"$/g, '');
  }
  return undefined;
}

/** Whether a Host header names the public host (public-url.ts; an explicit default :443 included). */
export function isPublicHost(host: string | undefined, publicAccess: PublicAccess | undefined): boolean {
  if (!publicAccess || host === undefined) return false;
  const name = host.toLowerCase();
  return name === publicAccess.host || name === `${publicAccess.host}:443`;
}

/**
 * Whether the browser reached this page over HTTPS: a TLS socket, X-Forwarded-Proto: https from a loopback proxy, or,
 * with a public address (public-url.ts), its Host, or a trusted proxy's X-Forwarded-Proto or Forwarded: proto=https.
 */
export function isHttps(req: http.IncomingMessage, publicAccess?: PublicAccess): boolean {
  if ((req.socket as Partial<TLSSocket>).encrypted) return true;
  const proto = firstHeader(req.headers['x-forwarded-proto']);
  if (isLoopback(req.socket.remoteAddress) && proto === 'https') return true;
  if (!publicAccess) return false;
  if (isPublicHost(req.headers.host, publicAccess)) return true;
  const peer = peerAddress(req.socket.remoteAddress)?.toLowerCase();
  const trusted = peer !== undefined && publicAccess.trustedProxies.has(peer);
  return trusted && (proto ?? forwardedProto(req.headers.forwarded)) === 'https';
}

/**
 * A browser Origin this request may come from: the page's own as the browser names it, or the public address's (it is
 * ours, whatever Host the proxy in front sends).
 */
export function originOk(req: http.IncomingMessage, origin: string, publicAccess?: PublicAccess): boolean {
  return (
    origin === `${isHttps(req, publicAccess) ? 'https' : 'http'}://${req.headers.host}` ||
    origin === publicAccess?.origin
  );
}

/** A browser request from this page itself (no Origin: not a browser's cross-site request). */
export function sameOrigin(req: http.IncomingMessage, publicAccess?: PublicAccess): boolean {
  const origin = req.headers.origin;
  return origin === undefined || originOk(req, origin, publicAccess);
}

/**
 * Whether this request may create the account: only from this computer, so a device on the network cannot claim a host
 * whose account was reset while LAN access is on. That is a local Host name (which any client can send) and a loopback
 * socket, not one a proxy opened for someone else. In Docker the socket shows the bridge whoever connects, so there it
 * is the port being published on this computer's 127.0.0.1 only (`publishedOn`) that says so.
 */
export function setupAllowed(req: http.IncomingMessage, publishedOn?: string): boolean {
  if (!localHost(req.headers.host)) return false;
  if (!isLoopback(req.socket.remoteAddress) && !isLoopback(publishedOn)) return false;
  return !forwarded(req) || isLoopback(forwardedFor(req));
}

/** Whether a proxy says it passes the request on for someone. */
const forwarded = (req: http.IncomingMessage) =>
  req.headers['x-forwarded-for'] !== undefined || /\bfor=/i.test(req.headers.forwarded ?? '');

/** The client the nearest proxy names: the last X-Forwarded-For entry (it adds its own; earlier ones can be forged). */
function forwardedFor(req: http.IncomingMessage): string | undefined {
  const header = req.headers['x-forwarded-for'];
  const last = peerAddress((Array.isArray(header) ? header.join(',') : header)?.split(',').at(-1)?.trim());
  return last && isIP(last) ? last.toLowerCase() : undefined;
}

/** An IPv6 address as its /64 (one household or server has a whole one); an IPv4 address as it is. */
function network(address: string): string {
  if (isIP(address) !== 6) return address;
  const [head = '', tail] = address.split('%')[0]!.split('::');
  const groups = head ? head.split(':') : [];
  if (tail !== undefined) {
    const rest = tail ? tail.split(':') : [];
    groups.push(...Array<string>(Math.max(0, 8 - groups.length - rest.length)).fill('0'), ...rest);
  }
  return `${groups
    .slice(0, 4)
    .map(group => Number.parseInt(group, 16).toString(16))
    .join(':')}::/64`;
}

/**
 * Whose sign-ins wait together (LoginBackoff): the other machine's address, the one a trusted proxy names included, so
 * visitors of the public address do not hold each other up. undefined: this computer, which never waits; a request
 * that came through a proxy here is not that. With the port published on the LAN (`publishedOn`), a device could pose
 * as the proxy behind Docker's bridge, so what it names is not believed.
 */
export function clientAddress(
  req: http.IncomingMessage,
  publicAccess?: PublicAccess,
  publishedOn?: string,
): string | undefined {
  const peer = peerAddress(req.socket.remoteAddress)?.toLowerCase();
  if (peer === undefined) return 'unknown';
  if (isLoopback(peer)) {
    if (forwarded(req)) return network(forwardedFor(req) ?? 'proxy');
    return isPublicHost(req.headers.host, publicAccess) ? 'proxy' : undefined;
  }
  const believed = publicAccess?.trustedProxies.has(peer) && (publishedOn === undefined || isLoopback(publishedOn));
  return network((believed ? forwardedFor(req) : undefined) ?? peer);
}

export function parseCookies(header: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  for (const part of (header ?? '').split(';')) {
    const at = part.indexOf('=');
    if (at <= 0) continue;
    const name = part.slice(0, at).trim();
    if (!cookies.has(name)) cookies.set(name, part.slice(at + 1).trim());
  }
  return cookies;
}

const cookieName = (secure: boolean) => (secure ? SECURE_SESSION_COOKIE : SESSION_COOKIE);
export const sessionCookie = (token: string, maxAgeSeconds: number, secure: boolean) =>
  `${cookieName(secure)}=${token}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`;
export const clearedCookie = (secure: boolean) =>
  `${cookieName(secure)}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`;

/** How a request carries its session: the page's cookie, or an app's `Authorization: Bearer` header. */
export type SessionVia = 'cookie' | 'bearer';

/**
 * The session token a request carries. An Authorization header decides alone (a malformed one is no session, never a
 * fall back to the cookie); without one, the cookie for this request's protocol.
 */
export function requestToken(
  req: http.IncomingMessage,
  publicAccess?: PublicAccess,
): { token: string; via: SessionVia } | undefined {
  const authorization = req.headers.authorization;
  if (typeof authorization === 'string') {
    const match = /^Bearer\s+([\w-]+)$/i.exec(authorization.trim());
    return match ? { token: match[1]!, via: 'bearer' } : undefined;
  }
  const token = parseCookies(req.headers.cookie).get(cookieName(isHttps(req, publicAccess)));
  return token ? { token, via: 'cookie' } : undefined;
}

export interface Signed {
  session: AuthenticatedSession;
  token: string;
  via: SessionVia;
  /** A Set-Cookie renewing the Max-Age of a cookie session extended just now; else undefined (always for a token). */
  renew: string | undefined;
}

/** The request's valid session, if any. */
export function authenticateRequest(
  accounts: Accounts,
  req: http.IncomingMessage,
  publicAccess?: PublicAccess,
): Signed | undefined {
  const carried = requestToken(req, publicAccess);
  if (!carried) return undefined;
  const session = accounts.authenticate(carried.token);
  if (!session) return undefined;
  const renew =
    carried.via === 'cookie' && session.refreshed
      ? sessionCookie(carried.token, accounts.sessionMaxAgeSeconds, isHttps(req, publicAccess))
      : undefined;
  return { session, token: carried.token, via: carried.via, renew };
}

export class HttpError extends Error {
  readonly status: number;
  readonly headers: Record<string, string>;
  constructor(status: number, message: string, headers: Record<string, string> = {}) {
    super(message);
    this.status = status;
    this.headers = headers;
  }
}

export function readJson(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (firstHeader(req.headers['content-type'])?.split(';')[0]?.trim() !== 'application/json') {
      reject(new HttpError(415, 'Send JSON.'));
      req.resume();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new HttpError(413, 'Too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(new HttpError(400, 'Not valid JSON.'));
      }
    });
    req.on('error', reject);
  });
}

function send(
  res: http.ServerResponse,
  status: number,
  body?: object,
  cookies: (string | undefined)[] = [],
  headers: Record<string, string> = {},
) {
  const setCookie = cookies.filter((cookie): cookie is string => cookie !== undefined);
  res.writeHead(status, {
    ...headers,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    ...(body ? { 'content-type': 'application/json; charset=utf-8' } : {}),
    ...(setCookie.length ? { 'set-cookie': setCookie } : {}),
  });
  res.end(body ? JSON.stringify(body) : undefined);
}

async function credentials(req: http.IncomingMessage) {
  const parsed = LoginBodySchema.safeParse(await readJson(req));
  if (!parsed.success) throw new HttpError(400, 'A username (1–64 characters) and a password (8–256) are needed.');
  return { username: parsed.data.username.trim(), password: parsed.data.password, client: parsed.data.client ?? 'web' };
}

export interface AuthApi {
  accounts: Accounts;
  /** In Docker: the computer's address the port is published on (setupAllowed, clientAddress). */
  publishedOn?: string;
  /** Sign-ins from other machines. */
  backoff: LoginBackoff;
  /** This session signed out: close its sockets. */
  signedOut(sessionId: string): void;
  log(line: string): void;
  /** The public address in effect now (public-url.ts), read per request. */
  publicAccess?(): PublicAccess | undefined;
}

/** The public address in effect for this request, and whether the request came over HTTPS. */
function scheme(api: AuthApi, req: http.IncomingMessage) {
  const pub = api.publicAccess?.();
  return { pub, secure: isHttps(req, pub) };
}

/** Answers every /api/ request. */
export async function handleApi(api: AuthApi, req: http.IncomingMessage, res: http.ServerResponse, pathname: string) {
  const { accounts } = api;
  const method = req.method ?? 'GET';
  const { pub, secure } = scheme(api, req);
  try {
    if (method !== 'GET' && method !== 'HEAD' && !sameOrigin(req, pub)) throw new HttpError(403, 'Not from this page.');

    if (pathname === '/api/auth/status' && method === 'GET') {
      const signed = authenticateRequest(accounts, req, pub);
      const status: AuthStatus = {
        setup: !accounts.exists(),
        signedIn: signed !== undefined,
        ...(signed ? { username: signed.session.username } : {}),
      };
      send(res, 200, status, [signed?.renew]);
      return;
    }
    if (pathname === '/api/auth/setup' && method === 'POST') {
      if (!setupAllowed(req, api.publishedOn))
        throw new HttpError(403, 'Set up the account on the computer the host runs on.');
      const { username, password } = await credentials(req);
      if (!username) throw new HttpError(400, 'A username is needed.');
      const issued = await accounts.create(username, password, req.headers['user-agent']);
      if (!issued) throw new HttpError(409, 'The account already exists.');
      api.log(`[account] Account ${JSON.stringify(username)} created`);
      send(res, 204, undefined, [sessionCookie(issued.token, issued.maxAgeSeconds, secure)]);
      return;
    }
    if (pathname === '/api/auth/login' && method === 'POST') {
      await login(api, req, res, pub, secure);
      return;
    }
    if (pathname === '/api/auth/logout' && method === 'POST') {
      const signed = authenticateRequest(accounts, req, pub);
      if (signed) {
        accounts.revoke(signed.session.sessionId);
        api.signedOut(signed.session.sessionId);
      }
      send(res, 204, undefined, signed?.via === 'bearer' ? [] : [clearedCookie(secure)]);
      return;
    }
    if (pathname === '/api/auth/password' && method === 'POST') {
      await changePassword(api, req, res, pub);
      return;
    }
    if (pathname === '/api/auth/sessions' || pathname.startsWith('/api/auth/sessions/')) {
      sessionsApi(api, req, res, pathname, pub);
      return;
    }
    throw new HttpError(404, 'Not found.');
  } catch (error) {
    if (error instanceof HttpError) send(res, error.status, { error: error.message }, [], error.headers);
    else {
      api.log(`[account] Request failed: ${error instanceof Error ? error.message : String(error)}`);
      send(res, 500, { error: 'Something went wrong.' });
    }
  }
}

/**
 * A sign-in; one from another machine waits its turn (LoginBackoff) before the password is checked. The page gets the
 * cookie, an app (client 'app') its token in the answer.
 */
async function login(
  api: AuthApi,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pub: PublicAccess | undefined,
  secure: boolean,
) {
  const address = clientAddress(req, pub, api.publishedOn);
  const wait = address === undefined ? 0 : api.backoff.take(address);
  if (wait) throw new HttpError(429, 'Too many attempts. Try again later.', { 'retry-after': String(wait) });
  let result: 'wrong' | 'right' | 'none' = 'none';
  try {
    const { username, password, client } = await credentials(req);
    const issued = await api.accounts.login(username, password, req.headers['user-agent']);
    result = issued ? 'right' : 'wrong';
    if (!issued) throw new HttpError(401, 'Wrong username or password.');
    if (client === 'app') {
      const answer: AppSignIn = { username, token: issued.token, expiresAt: issued.expiresAt };
      send(res, 200, answer);
    } else send(res, 204, undefined, [sessionCookie(issued.token, issued.maxAgeSeconds, secure)]);
  } finally {
    if (address !== undefined) api.backoff.settle(address, result);
  }
}

/**
 * Settings → Account → Change password: needs the current password; every other browser and app is signed out (its
 * pages close at once), the asking one stays signed in.
 */
async function changePassword(
  api: AuthApi,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pub: PublicAccess | undefined,
) {
  const signed = authenticateRequest(api.accounts, req, pub);
  if (!signed) throw new HttpError(401, 'Sign in first.');
  const parsed = ChangePasswordBodySchema.safeParse(await readJson(req));
  if (!parsed.success) throw new HttpError(400, 'The new password needs 8–256 characters.');
  const others = await api.accounts.changePassword(
    signed.session.sessionId,
    parsed.data.currentPassword,
    parsed.data.newPassword,
  );
  if (!others) throw new HttpError(403, 'The current password is wrong.');
  api.log('[account] Password changed; other sessions signed out');
  for (const id of others) api.signedOut(id);
  send(res, 204, undefined, [signed.renew]);
}

/** Settings → Devices: the signed-in browsers, and signing one out (its pages close at once). */
function sessionsApi(
  api: AuthApi,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pathname: string,
  pub: PublicAccess | undefined,
) {
  const { accounts } = api;
  const signed = authenticateRequest(accounts, req, pub);
  if (!signed) throw new HttpError(401, 'Sign in first.');
  const current = signed.session.sessionId;
  if (pathname === '/api/auth/sessions' && req.method === 'GET') {
    const list: SessionsList = {
      username: signed.session.username,
      sessions: accounts.sessions().map(session => ({ ...session, current: session.id === current })),
    };
    send(res, 200, list, [signed.renew]);
    return;
  }
  const revoke = /^\/api\/auth\/sessions\/([\w-]{1,64})$/.exec(pathname);
  if (!revoke || req.method !== 'DELETE') throw new HttpError(404, 'Not found.');
  const id = revoke[1]!;
  if (!accounts.revoke(id)) throw new HttpError(404, 'There is no such session.');
  api.signedOut(id);
  send(
    res,
    204,
    undefined,
    id === current && signed.via === 'cookie' ? [clearedCookie(isHttps(req, pub))] : [signed.renew],
  );
}
