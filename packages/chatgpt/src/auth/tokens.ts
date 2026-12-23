// The tokens a ChatGPT sign-in gives (an access token for about an hour, a refresh token, an ID token), what is read
// from them (the ChatGPT account id every request names, the email and plan to show), and their refresh. The JWTs are
// only decoded, never verified: they come straight from the OAuth server over https and go back to OpenAI unchanged.
import type { ChatGptBackend } from '../backend.ts';

export interface ChatGptTokens {
  accessToken: string;
  refreshToken: string;
  idToken?: string;
  /** Epoch ms the access token stops working. */
  expiresAt: number;
  /** The ChatGPT account (workspace) the requests are billed to; sent as ChatGPT-Account-Id. */
  accountId: string;
  email?: string;
  /** plus, pro, business… as the token says. */
  planType?: string;
}

/** Why a sign-in or a refresh failed; the host words each one. */
export type ChatGptAuthErrorCode =
  | 'denied' // the user said no on OpenAI's page
  | 'state-mismatch' // the redirect is not from this sign-in
  | 'no-code' // the pasted address carries no code
  | 'exchange-failed' // the token endpoint refused the code
  | 'no-account' // the tokens name no ChatGPT account
  | 'expired' // the refresh token no longer works: sign in again
  | 'network' // OpenAI could not be reached
  | 'port-busy' // another app holds the callback port: paste the address instead
  | 'timeout'
  | 'cancelled'
  | 'device-unavailable'; // OpenAI gave no code for a device-code sign-in

export class ChatGptAuthError extends Error {
  readonly code: ChatGptAuthErrorCode;
  constructor(code: ChatGptAuthErrorCode, detail?: string) {
    super(detail ? `ChatGPT sign-in: ${code} (${detail})` : `ChatGPT sign-in: ${code}`);
    this.code = code;
  }
}

/** The claim objects OpenAI puts in its tokens. */
const AUTH_CLAIM = 'https://api.openai.com/auth';
const PROFILE_CLAIM = 'https://api.openai.com/profile';
/** A token without expires_in or exp is taken to last this long. */
const DEFAULT_LIFETIME_MS = 60 * 60_000;

/** A JWT's payload, or undefined when it is not one. */
export function jwtClaims(token: string | undefined): Record<string, unknown> | undefined {
  const payload = token?.split('.')[1];
  if (!payload) return undefined;
  try {
    const value: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

const textOf = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
const objectOf = (value: unknown) =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;

/** The account id, email and plan the tokens carry (the ID token first, then the access token). */
function accountOf(...tokens: (string | undefined)[]) {
  let accountId: string | undefined;
  let email: string | undefined;
  let planType: string | undefined;
  for (const token of tokens) {
    const claims = jwtClaims(token);
    if (!claims) continue;
    const auth = objectOf(claims[AUTH_CLAIM]);
    const organizations = Array.isArray(claims.organizations) ? claims.organizations : [];
    accountId ??=
      textOf(claims.chatgpt_account_id) ?? textOf(auth?.chatgpt_account_id) ?? textOf(objectOf(organizations[0])?.id);
    email ??= textOf(claims.email) ?? textOf(objectOf(claims[PROFILE_CLAIM])?.email);
    planType ??= textOf(auth?.chatgpt_plan_type);
  }
  return { accountId, email, planType };
}

/** When the access token stops working: expires_in (seconds) from now, else its exp claim, else an hour. */
function expiryOf(expiresIn: unknown, accessToken: string, now: number): number {
  if (typeof expiresIn === 'number' && expiresIn > 0) return now + expiresIn * 1000;
  const exp = jwtClaims(accessToken)?.exp;
  return typeof exp === 'number' ? exp * 1000 : now + DEFAULT_LIFETIME_MS;
}

/**
 * The tokens from a token endpoint's answer. `previous` fills in what a refresh may leave out (a refresh token that
 * did not rotate, the ID token). Throws ChatGptAuthError when a token or the account is missing.
 */
export function tokensFrom(answer: unknown, now: number, previous?: ChatGptTokens): ChatGptTokens {
  const body = objectOf(answer);
  const accessToken = textOf(body?.access_token);
  const refreshToken = textOf(body?.refresh_token) ?? previous?.refreshToken;
  const idToken = textOf(body?.id_token) ?? previous?.idToken;
  if (!accessToken || !refreshToken) throw new ChatGptAuthError('exchange-failed', 'no tokens in the answer');
  const account = accountOf(idToken, accessToken);
  const accountId = account.accountId ?? previous?.accountId;
  if (!accountId) throw new ChatGptAuthError('no-account');
  const expiresAt = expiryOf(body?.expires_in, accessToken, now);
  const email = account.email ?? previous?.email;
  const planType = account.planType ?? previous?.planType;
  return {
    accessToken,
    refreshToken,
    ...(idToken ? { idToken } : {}),
    expiresAt,
    accountId,
    ...(email ? { email } : {}),
    ...(planType ? { planType } : {}),
  };
}

/** Tokens read back from storage: undefined when a field is missing or of the wrong kind (a file edited by hand). */
export function savedTokens(value: unknown): ChatGptTokens | undefined {
  const raw = objectOf(value);
  if (!raw) return undefined;
  const { accessToken, refreshToken, idToken, expiresAt, accountId, email, planType } = raw;
  if (typeof accessToken !== 'string' || typeof refreshToken !== 'string' || typeof accountId !== 'string')
    return undefined;
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) return undefined;
  return {
    accessToken,
    refreshToken,
    ...(typeof idToken === 'string' ? { idToken } : {}),
    expiresAt,
    accountId,
    ...(typeof email === 'string' ? { email } : {}),
    ...(typeof planType === 'string' ? { planType } : {}),
  };
}

/** POST {issuer}/oauth/token, form-encoded; the answer's JSON, or a ChatGptAuthError. */
export async function tokenRequest(
  backend: ChatGptBackend,
  form: Record<string, string>,
  fetcher: typeof fetch,
  failure: ChatGptAuthErrorCode | ((status: number) => ChatGptAuthErrorCode),
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetcher(`${backend.issuer}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams(form).toString(),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new ChatGptAuthError('network');
  }
  const body: unknown = await response.json().catch(() => undefined);
  if (response.ok) return body;
  // The OAuth error code only (invalid_grant…): the description can quote the token.
  const error = textOf(objectOf(body)?.error);
  const code = typeof failure === 'function' ? failure(response.status) : failure;
  throw new ChatGptAuthError(code, `HTTP ${response.status}${error && /^[a-z_]+$/.test(error) ? ` ${error}` : ''}`);
}

/**
 * New tokens for `tokens` from its refresh token. A refusal (400 or 401: the refresh token was used up, revoked or
 * expired) is 'expired': the user signs in again. 'network' (not reached, busy, or failing: 429, 5xx…) leaves the saved tokens as they are, to try again later.
 */
export async function refreshTokens(
  backend: ChatGptBackend,
  tokens: ChatGptTokens,
  fetcher: typeof fetch,
  now: () => number,
): Promise<ChatGptTokens> {
  const answer = await tokenRequest(
    backend,
    { grant_type: 'refresh_token', refresh_token: tokens.refreshToken, client_id: backend.clientId },
    fetcher,
    status => (status === 400 || status === 401 ? 'expired' : 'network'),
  );
  return tokensFrom(answer, now(), tokens);
}
