// One ChatGPT sign-in with a code (the device-code flow Codex offers for a computer without a browser), for a host the
// browser cannot come back to on localhost:1455 (opened from a phone, run on a server):
// 1. start() asks {issuer}{userCodePath} for a code; the user opens {issuer}{verifyPath} anywhere and enters it.
// 2. {issuer}{tokenPath} is polled every `interval` seconds: 403 and 404 mean the code is not entered yet; anything
//    else that is not a success ends the sign-in. It gives up after 15 minutes.
// 3. The success carries an authorization code and its PKCE verifier (OpenAI made the pair), exchanged at
//    {issuer}/oauth/token like the browser sign-in's code; `done` resolves with the tokens.
// The user first turns device-code sign-in on in ChatGPT's security settings; without it the code is refused on
// OpenAI's page and this sign-in runs until it times out or is cancelled.
import { setTimeout as delay } from 'node:timers/promises';
import type { ChatGptBackend, DeviceAuthPaths } from '../backend.ts';
import { ChatGptAuthError, type ChatGptTokens, tokenRequest, tokensFrom } from './tokens.ts';

/** A code not entered in this long ends the sign-in with 'timeout'. */
export const DEVICE_SIGN_IN_TIMEOUT_MS = 15 * 60_000;
/** Added to the server's interval, so a poll never comes early. */
const POLL_SLACK_MS = 500;
/** The interval when the server gives none (seconds). */
const DEFAULT_INTERVAL_S = 5;
const REQUEST_TIMEOUT_MS = 30_000;

/** What the user is shown, and what the polls name. */
export interface DeviceCode {
  deviceAuthId: string;
  userCode: string;
  /** Between polls (the server's interval and the slack). */
  intervalMs: number;
  /** The page the code is entered on. */
  verifyUrl: string;
}

/** What a finished device sign-in gives: a code and the verifier it is exchanged with. */
export interface DeviceGrant {
  authorizationCode: string;
  codeVerifier: string;
}

const objectOf = (value: unknown) =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
const textOf = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

function pathsOf(backend: ChatGptBackend): DeviceAuthPaths {
  if (!backend.deviceAuth) throw new ChatGptAuthError('device-unavailable', `${backend.name} has no device sign-in`);
  return backend.deviceAuth;
}

/** The interval in seconds, as a number or a numeric string (Codex's server sends a string); 1–60. */
function intervalOf(value: unknown): number {
  const seconds = typeof value === 'string' ? Number(value.trim()) : value;
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return DEFAULT_INTERVAL_S;
  return Math.min(60, Math.max(1, seconds));
}

/** POST a JSON body; a cancelled request is 'cancelled', one that does not reach OpenAI 'network'. */
async function postJson(fetcher: typeof fetch, url: string, body: unknown, signal?: AbortSignal): Promise<Response> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  try {
    return await fetcher(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch {
    throw new ChatGptAuthError(signal?.aborted ? 'cancelled' : 'network');
  }
}

/** A code for the user to enter. Throws 'device-unavailable' when OpenAI gives none. */
export async function requestDeviceCode(
  backend: ChatGptBackend,
  fetcher: typeof fetch,
  signal?: AbortSignal,
): Promise<DeviceCode> {
  const paths = pathsOf(backend);
  const response = await postJson(
    fetcher,
    `${backend.issuer}${paths.userCodePath}`,
    { client_id: backend.clientId },
    signal,
  );
  const body = objectOf(await response.json().catch(() => undefined));
  if (!response.ok) throw new ChatGptAuthError('device-unavailable', `HTTP ${response.status}`);
  const deviceAuthId = textOf(body?.device_auth_id);
  const userCode = textOf(body?.user_code) ?? textOf(body?.usercode);
  if (!deviceAuthId || !userCode) throw new ChatGptAuthError('device-unavailable', 'no code in the answer');
  return {
    deviceAuthId,
    userCode,
    intervalMs: intervalOf(body?.interval) * 1000 + POLL_SLACK_MS,
    verifyUrl: `${backend.issuer}${paths.verifyPath}`,
  };
}

/** One poll: the grant once the code is entered, undefined while it is not. Any other answer ends the sign-in. */
export async function pollDeviceCode(
  backend: ChatGptBackend,
  code: DeviceCode,
  fetcher: typeof fetch,
  signal?: AbortSignal,
): Promise<DeviceGrant | undefined> {
  const url = `${backend.issuer}${pathsOf(backend).tokenPath}`;
  const response = await postJson(
    fetcher,
    url,
    { device_auth_id: code.deviceAuthId, user_code: code.userCode },
    signal,
  );
  if (response.status === 403 || response.status === 404) {
    await response.body?.cancel().catch(() => {});
    return undefined;
  }
  const body = objectOf(await response.json().catch(() => undefined));
  if (!response.ok) throw new ChatGptAuthError('exchange-failed', `HTTP ${response.status}`);
  const authorizationCode = textOf(body?.authorization_code);
  const codeVerifier = textOf(body?.code_verifier);
  if (!authorizationCode || !codeVerifier) throw new ChatGptAuthError('exchange-failed', 'no code in the answer');
  return { authorizationCode, codeVerifier };
}

/** POST {issuer}/oauth/token with the grant's code and verifier, redirect {issuer}{callbackPath}. */
export async function exchangeDeviceGrant(
  backend: ChatGptBackend,
  grant: DeviceGrant,
  fetcher: typeof fetch,
  now: () => number,
): Promise<ChatGptTokens> {
  const answer = await tokenRequest(
    backend,
    {
      grant_type: 'authorization_code',
      code: grant.authorizationCode,
      redirect_uri: `${backend.issuer}${pathsOf(backend).callbackPath}`,
      client_id: backend.clientId,
      code_verifier: grant.codeVerifier,
    },
    fetcher,
    'exchange-failed',
  );
  return tokensFrom(answer, now());
}

export interface DeviceSignInOptions {
  timeoutMs?: number;
  fetch?: typeof fetch;
  now?: () => number;
  /** Tests: the wait between polls (it rejects when `signal` aborts). */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

const sleepFor = (ms: number, signal: AbortSignal) =>
  delay(ms, undefined, { signal, ref: false }).then(() => undefined);

export class DeviceSignIn {
  /** The code the user enters. */
  readonly userCode: string;
  /** The page it is entered on. */
  readonly verifyUrl: string;
  /** Tokens, or a ChatGptAuthError. */
  readonly done: Promise<ChatGptTokens>;
  /** Like SignIn.closed: a device sign-in holds no port. */
  readonly closed = Promise.resolve();

  readonly #abort = new AbortController();
  #settled = false;
  #resolve!: (tokens: ChatGptTokens) => void;
  #reject!: (error: unknown) => void;

  private constructor(backend: ChatGptBackend, code: DeviceCode, options: DeviceSignInOptions) {
    this.userCode = code.userCode;
    this.verifyUrl = code.verifyUrl;
    this.done = new Promise((resolve, reject) => {
      this.#resolve = resolve;
      this.#reject = reject;
    });
    // Nobody may be waiting yet; the rejection is still delivered to whoever awaits `done`.
    this.done.catch(() => {});
    this.#poll(backend, code, options).then(
      tokens => this.#end(undefined, tokens),
      (error: unknown) =>
        this.#end(error instanceof ChatGptAuthError ? error : new ChatGptAuthError('exchange-failed')),
    );
  }

  /** Asks OpenAI for a code (throws ChatGptAuthError when it gives none) and starts polling for it. */
  static async start(backend: ChatGptBackend, options: DeviceSignInOptions = {}): Promise<DeviceSignIn> {
    const code = await requestDeviceCode(backend, options.fetch ?? fetch);
    return new DeviceSignIn(backend, code, options);
  }

  cancel(): void {
    this.#end(new ChatGptAuthError('cancelled'));
  }

  async #poll(backend: ChatGptBackend, code: DeviceCode, options: DeviceSignInOptions): Promise<ChatGptTokens> {
    const fetcher = options.fetch ?? fetch;
    const now = options.now ?? Date.now;
    const sleep = options.sleep ?? sleepFor;
    const signal = this.#abort.signal;
    const deadline = now() + (options.timeoutMs ?? DEVICE_SIGN_IN_TIMEOUT_MS);
    for (;;) {
      await sleep(code.intervalMs, signal);
      if (signal.aborted) throw new ChatGptAuthError('cancelled');
      const grant = await pollDeviceCode(backend, code, fetcher, signal);
      if (grant) return exchangeDeviceGrant(backend, grant, fetcher, now);
      if (now() >= deadline) throw new ChatGptAuthError('timeout');
    }
  }

  #end(error: unknown, tokens?: ChatGptTokens) {
    if (this.#settled) return;
    this.#settled = true;
    this.#abort.abort();
    if (tokens) this.#resolve(tokens);
    else this.#reject(error);
  }
}
