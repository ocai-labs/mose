// The signed-in ChatGPT account as requests use it: the saved tokens (the host keeps them; this package never touches
// a file), refreshed shortly before the access token runs out. One refresh at a time: a refresh token is single-use,
// so two requests that find the token old share the same refresh. A refused refresh signs the account out.

import { ChatGptAuthError, type ChatGptTokens, refreshTokens } from './auth/tokens.ts';
import type { ChatGptBackend } from './backend.ts';

/** Where the tokens live (the host: a 0600 file in its state directory). */
export interface TokenStore {
  read(): ChatGptTokens | undefined;
  /** undefined: signed out. */
  write(tokens: ChatGptTokens | undefined): void;
}

/** What may be shown of the account: never a token. */
export interface ChatGptAccount {
  accountId: string;
  email?: string;
  planType?: string;
}

/** Refresh when the access token has less than this left. */
export const REFRESH_MARGIN_MS = 2 * 60_000;

export interface ChatGptSessionOptions {
  backend: ChatGptBackend;
  store: TokenStore;
  fetch?: typeof fetch;
  now?: () => number;
  log?: (line: string) => void;
}

export class ChatGptSession {
  readonly backend: ChatGptBackend;
  readonly #store: TokenStore;
  /** The fetch that reaches OpenAI (tests pass a fake); requests on the account use it too. */
  readonly fetch: typeof fetch;
  readonly #now: () => number;
  readonly #log: (line: string) => void;
  #refreshing: Promise<ChatGptTokens> | undefined;

  constructor(options: ChatGptSessionOptions) {
    this.backend = options.backend;
    this.#store = options.store;
    this.fetch = options.fetch ?? fetch;
    this.#now = options.now ?? Date.now;
    this.#log = options.log ?? (() => {});
  }

  /** The account, or undefined when signed out. */
  account(): ChatGptAccount | undefined {
    const tokens = this.#store.read();
    if (!tokens) return undefined;
    return {
      accountId: tokens.accountId,
      ...(tokens.email ? { email: tokens.email } : {}),
      ...(tokens.planType ? { planType: tokens.planType } : {}),
    };
  }

  /** After a sign-in. */
  signedIn(tokens: ChatGptTokens): void {
    this.#refreshing = undefined;
    this.#store.write(tokens);
  }

  signOut(): void {
    this.#refreshing = undefined;
    this.#store.write(undefined);
  }

  /**
   * A working access token and the account it is for. `force`: refresh even if it still looks valid (the server
   * refused it). Throws ChatGptAuthError: 'expired' when signed out or the refresh was refused, 'network' otherwise.
   */
  async credentials(force = false): Promise<{ accessToken: string; accountId: string }> {
    const tokens = this.#store.read();
    if (!tokens) throw new ChatGptAuthError('expired', 'not signed in');
    if (!force && tokens.expiresAt - this.#now() > REFRESH_MARGIN_MS)
      return { accessToken: tokens.accessToken, accountId: tokens.accountId };
    const fresh = await this.#refresh(tokens);
    return { accessToken: fresh.accessToken, accountId: fresh.accountId };
  }

  #refresh(tokens: ChatGptTokens): Promise<ChatGptTokens> {
    if (this.#refreshing) return this.#refreshing;
    const refreshing = refreshTokens(this.backend, tokens, this.fetch, this.#now)
      .then(
        fresh => {
          // Signed out (or in again) while it ran: what is saved now wins.
          if (this.#store.read()?.refreshToken === tokens.refreshToken) this.#store.write(fresh);
          return fresh;
        },
        (error: unknown) => {
          if (error instanceof ChatGptAuthError && error.code === 'expired') {
            this.#log(`[chatgpt] The sign-in ended (${error.message}); sign in again`);
            if (this.#store.read()?.refreshToken === tokens.refreshToken) this.#store.write(undefined);
          }
          throw error;
        },
      )
      .finally(() => {
        // Not one started since, after a sign-out and a new sign-in.
        if (this.#refreshing === refreshing) this.#refreshing = undefined;
      });
    this.#refreshing = refreshing;
    return refreshing;
  }
}
