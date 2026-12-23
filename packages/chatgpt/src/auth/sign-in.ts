// One ChatGPT sign-in in the browser (OAuth 2.0 authorization code with PKCE, a public client):
// 1. start() makes a PKCE pair and a state, and listens on the backend's callback port (localhost:1455 for Codex).
// 2. The user opens `url`, signs in on OpenAI's page, and the browser comes back to http://localhost:1455/auth/callback.
// 3. The code in that redirect is exchanged for tokens; `done` resolves with them.
// When the browser cannot reach the callback (mose opened from a phone, the port held by another app, a container
// without the port published), the user copies the address the browser ended on and paste() takes it instead.
// A sign-in ends once: the first callback or paste that carries this sign-in's state wins.
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { type ChatGptBackend, redirectUri } from '../backend.ts';
import { ChatGptAuthError, type ChatGptTokens, tokenRequest, tokensFrom } from './tokens.ts';

/** A sign-in not finished in this long ends with 'timeout'. */
export const SIGN_IN_TIMEOUT_MS = 10 * 60_000;

export interface Pkce {
  verifier: string;
  challenge: string;
}

/** A verifier of 64 URL-safe characters and its S256 challenge. */
export function createPkce(): Pkce {
  const verifier = randomBytes(48).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

/** The page on OpenAI's site the user signs in on. */
export function authorizeUrl(backend: ChatGptBackend, pkce: Pkce, state: string): string {
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: backend.clientId,
    redirect_uri: redirectUri(backend),
    scope: backend.scope,
    code_challenge: pkce.challenge,
    code_challenge_method: 'S256',
    state,
    ...backend.authorizeParams,
  });
  return `${backend.issuer}/oauth/authorize?${query}`;
}

/** The code in a redirect for the sign-in with `state`; throws ChatGptAuthError for a refusal or a foreign redirect. */
export function codeFromRedirect(address: string, state: string): string {
  let url: URL;
  try {
    // A bare query (?code=…&state=…) is taken as well as the whole address.
    url = new URL(address.trim(), 'http://localhost/');
  } catch {
    throw new ChatGptAuthError('no-code');
  }
  const error = url.searchParams.get('error');
  if (error) throw new ChatGptAuthError(error === 'access_denied' ? 'denied' : 'exchange-failed', 'refused');
  const code = url.searchParams.get('code');
  if (!code) throw new ChatGptAuthError('no-code');
  if (url.searchParams.get('state') !== state) throw new ChatGptAuthError('state-mismatch');
  return code;
}

/** POST {issuer}/oauth/token with the code and the verifier. */
export async function exchangeCode(
  backend: ChatGptBackend,
  code: string,
  pkce: Pkce,
  fetcher: typeof fetch,
  now: () => number,
): Promise<ChatGptTokens> {
  const answer = await tokenRequest(
    backend,
    {
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri(backend),
      client_id: backend.clientId,
      code_verifier: pkce.verifier,
    },
    fetcher,
    'exchange-failed',
  );
  return tokensFrom(answer, now());
}

const page = (title: string, text: string) =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:16px system-ui;margin:4rem auto;max-width:32rem;text-align:center"><h1 style="font-size:1.25rem">${title}</h1><p>${text}</p></body>`;

export interface SignInOptions {
  /** The address the callback server listens on: 127.0.0.1 on a computer, 0.0.0.0 in a container whose port is
   * published to the computer's 127.0.0.1 only. */
  listenHost?: string;
  /** Tests: listen on another port (0: any free one) instead of the backend's. */
  listenPort?: number;
  timeoutMs?: number;
  fetch?: typeof fetch;
  now?: () => number;
}

export class SignIn {
  /** The page to open. */
  readonly url: string;
  /** Tokens, or a ChatGptAuthError. */
  readonly done: Promise<ChatGptTokens>;
  /** Whether the browser can come back on its own; false: the address has to be pasted. */
  readonly listening: boolean;
  /** Resolves once the callback port is free again (after the sign-in ended). */
  readonly closed: Promise<void>;

  readonly #backend: ChatGptBackend;
  readonly #pkce: Pkce;
  readonly #state: string;
  readonly #server: Server | undefined;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #timer: ReturnType<typeof setTimeout>;
  #settled = false;
  /** The exchange under way, if any: a second redirect (the callback and a paste) waits for it. */
  #exchange: Promise<void> | undefined;
  #resolve!: (tokens: ChatGptTokens) => void;
  #reject!: (error: unknown) => void;

  private constructor(backend: ChatGptBackend, server: Server | undefined, options: SignInOptions) {
    this.#backend = backend;
    this.#pkce = createPkce();
    this.#state = randomBytes(32).toString('base64url');
    this.#server = server;
    this.#fetch = options.fetch ?? fetch;
    this.#now = options.now ?? Date.now;
    this.url = authorizeUrl(backend, this.#pkce, this.#state);
    this.listening = server !== undefined;
    this.closed = server ? new Promise(resolve => server.once('close', () => resolve())) : Promise.resolve();
    this.done = new Promise((resolve, reject) => {
      this.#resolve = resolve;
      this.#reject = reject;
    });
    // Nobody may be waiting yet; the rejection is still delivered to whoever awaits `done`.
    this.done.catch(() => {});
    this.#timer = setTimeout(() => this.#end(new ChatGptAuthError('timeout')), options.timeoutMs ?? SIGN_IN_TIMEOUT_MS);
    this.#timer.unref?.();
    server?.on('request', (request, response) => {
      // A request target such as `//` is no URL: refused here, as a throw in this listener would end the host.
      const url = URL.parse(request.url ?? '/', 'http://localhost/');
      if (!url) {
        response.writeHead(400).end();
        return;
      }
      if (url.pathname !== backend.callbackPath) {
        response.writeHead(404).end();
        return;
      }
      response.setHeader('connection', 'close');
      this.#take(url.href).then(
        () =>
          response
            .writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
            .end(page('Signed in to ChatGPT', 'You can close this tab and go back to Mose.')),
        (error: unknown) =>
          response
            .writeHead(400, { 'content-type': 'text/html; charset=utf-8' })
            .end(
              page(
                'Not signed in',
                error instanceof ChatGptAuthError && error.code === 'denied'
                  ? 'The sign-in was cancelled.'
                  : 'Mose could not finish the sign-in. Go back to Mose and try again.',
              ),
            ),
      );
    });
  }

  /** Starts a sign-in. A callback port that cannot be listened on is not an error: the address is pasted instead. */
  static async start(backend: ChatGptBackend, options: SignInOptions = {}): Promise<SignIn> {
    const server = await listen(options.listenHost ?? '127.0.0.1', options.listenPort ?? backend.callbackPort);
    return new SignIn(backend, server, options);
  }

  /** The address the browser ended on (or its query), copied by the user. */
  paste(address: string): Promise<void> {
    return this.#take(address);
  }

  cancel(): void {
    this.#end(new ChatGptAuthError('cancelled'));
  }

  /** A redirect: a wrong one fails only this attempt (the user can paste again), a refusal ends the sign-in. */
  async #take(address: string): Promise<void> {
    if (this.#settled) throw new ChatGptAuthError('cancelled');
    if (this.#exchange) return this.#exchange;
    let code: string;
    try {
      code = codeFromRedirect(address, this.#state);
    } catch (error) {
      if (error instanceof ChatGptAuthError && error.code === 'denied') this.#end(error);
      throw error;
    }
    this.#exchange = exchangeCode(this.#backend, code, this.#pkce, this.#fetch, this.#now).then(
      tokens => this.#end(undefined, tokens),
      (error: unknown) => {
        this.#end(error);
        throw error;
      },
    );
    return this.#exchange;
  }

  #end(error: unknown, tokens?: ChatGptTokens) {
    if (this.#settled) return;
    this.#settled = true;
    clearTimeout(this.#timer);
    // Stops taking new connections; the callback's own page is still written, then its connection closes.
    this.#server?.close();
    this.#server?.closeIdleConnections();
    if (tokens) this.#resolve(tokens);
    else this.#reject(error);
  }
}

/** A server on host:port, or undefined when it cannot listen there (the port is taken). */
function listen(host: string, port: number): Promise<Server | undefined> {
  return new Promise(resolve => {
    const server = createServer();
    server.once('error', () => resolve(undefined));
    server.listen(port, host, () => resolve(server));
  });
}
