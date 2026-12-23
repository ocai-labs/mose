// The page's own sign-in, over REST (@mose/protocol's auth.ts). The host keeps the session in an HttpOnly cookie,
// which the page never reads: every request and the websockets send it by themselves.
import {
  type AuthStatus,
  AuthStatusSchema,
  type SessionsList,
  SessionsListSchema,
  type SignedInSession,
} from '@mose/protocol';
import { t } from '@/lib/i18n.ts';

export type { AuthStatus, SignedInSession };
export const MIN_PASSWORD = 8;
export const MAX_USERNAME = 64;

/** A refused request: `code` is the host's reason (from its `{ error }`), or `network` when it did not answer. */
export class AuthError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(authMessage(status, code));
    this.status = status;
    this.code = code;
  }
}

export function authMessage(status: number, code: string): string {
  if (code === 'network') return t('Could not reach Mose. Check that it is running.');
  if (status === 401) return t('Wrong username or password');
  if (status === 409) return t('An account has already been created. Sign in instead.');
  if (status === 403) return t('This page cannot sign in from here. Open it from the computer running Mose.');
  if (status === 429) return t('Too many attempts. Wait a minute and try again.');
  return t('Something went wrong. Try again.');
}

async function call(method: string, path: string, body?: object): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
  } catch {
    throw new AuthError(0, 'network');
  }
  const text = await response.text();
  let value: unknown;
  try {
    value = text ? JSON.parse(text) : undefined;
  } catch {
    value = undefined;
  }
  if (!response.ok) {
    const code = (value as { error?: unknown } | undefined)?.error;
    throw new AuthError(response.status, typeof code === 'string' ? code : 'unknown');
  }
  return value;
}

/** Whether an account exists and this browser is signed in. Throws AuthError (network) when the host does not answer. */
export async function authStatus(): Promise<AuthStatus> {
  const parsed = AuthStatusSchema.safeParse(await call('GET', '/api/auth/status'));
  if (!parsed.success) throw new AuthError(500, 'invalid-status');
  return parsed.data;
}
export const setupAccount = async (username: string, password: string) => {
  await call('POST', '/api/auth/setup', { username, password });
};
export const login = async (username: string, password: string) => {
  await call('POST', '/api/auth/login', { username, password });
};
export const logout = async () => {
  await call('POST', '/api/auth/logout');
};
/** Every other browser and app is signed out; this one stays. A wrong current password is AuthError 403. */
export const changePassword = async (currentPassword: string, newPassword: string) => {
  try {
    await call('POST', '/api/auth/password', { currentPassword, newPassword });
  } catch (error) {
    if (error instanceof AuthError && error.status === 403) throw new Error(t('The current password is wrong'));
    throw error;
  }
};

/** The browsers and apps signed in to this account, most recently used first. */
export async function listSessions(): Promise<SessionsList> {
  const parsed = SessionsListSchema.safeParse(await call('GET', '/api/auth/sessions'));
  if (!parsed.success) throw new AuthError(500, 'invalid-sessions');
  return parsed.data;
}

/** Signs that browser or app out. */
export const revokeSession = async (id: string) => {
  await call('DELETE', `/api/auth/sessions/${encodeURIComponent(id)}`);
};

/** Browsers and systems by a mark in the User-Agent, the first that matches (Edge says Chrome too, Chrome Safari). */
const BROWSERS: [RegExp, string][] = [
  [/Edg\//, 'Edge'],
  [/Firefox\//, 'Firefox'],
  [/Chrome\//, 'Chrome'],
  [/Safari\//, 'Safari'],
];
const SYSTEMS: [RegExp, string][] = [
  [/iPhone|iPad/, 'iOS'],
  [/Android/, 'Android'],
  [/Windows/, 'Windows'],
  [/Mac OS X|Macintosh/, 'macOS'],
  [/Linux/, 'Linux'],
];
const first = (marks: [RegExp, string][], agent: string) => marks.find(([mark]) => mark.test(agent))?.[1];

/** A short name for a signed-in browser, from its User-Agent: "Chrome on Windows". */
export function describeClient(session: Pick<SignedInSession, 'userAgent'>): string {
  const agent = session.userAgent ?? '';
  const browser = first(BROWSERS, agent);
  const system = first(SYSTEMS, agent);
  if (browser && system) return t('{browser} on {system}', { browser, system });
  return browser ?? system ?? t('Unknown browser');
}
