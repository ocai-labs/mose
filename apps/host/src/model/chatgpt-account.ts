// Settings → Model → ChatGPT: the signed-in ChatGPT account (packages/chatgpt) and its sign-in. The tokens live in
// <stateDir>/chatgpt.json (0600, like provider.json) and never reach a page or a log: pages get the email and plan
// only (chatgpt.state). One sign-in at a time; starting another ends the one under way.
//
// The sign-in's redirect is http://localhost:1455/auth/callback, the only one OpenAI allows this client. The host
// listens there on MOSE_CHATGPT_CALLBACK_HOST (127.0.0.1; 0.0.0.0 in the container, whose port 1455 is published to the
// computer's 127.0.0.1 only). A browser on another device, or a port another app holds (Codex's own sign-in), cannot
// come back by itself: the page then asks for the address the browser ended on (paste), or the user signs in with a
// code instead (the device-code sign-in: a code shown on the page, entered on OpenAI's, which the host polls for).
//
// Settings → Usage shows the plan's usage limits (planLimits), read from the backend at most once a minute.
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  ChatGptAuthError,
  type ChatGptModel,
  ChatGptSession,
  type ChatGptTokens,
  chatgptModel,
  codexBackend,
  DeviceSignIn,
  type DeviceSignInOptions,
  listModels,
  type PlanLimits,
  readPlanLimits,
  SignIn,
  savedTokens,
  type TokenStore,
} from '@mose/chatgpt';
import type { ChatGptState, ServerMessage } from '@mose/protocol';
import type { LanguageModel } from 'ai';
import type { Redactor } from '../shared/redact.ts';

/** A paste the user should read about (it is not this sign-in's address); the page shows its text. */
export class ChatGptRefusal extends Error {}

const PASTE_WORDS: Partial<Record<string, string>> = {
  'no-code': 'That address has no sign-in code in it. Copy the whole address from the tab OpenAI sent you to.',
  'state-mismatch': 'That address is from another sign-in. Start again and paste the address this one ends on.',
  denied: 'The sign-in was cancelled on OpenAI’s page.',
  cancelled: 'No sign-in is under way. Start one first.',
};
const DEVICE_PASTE = 'This sign-in uses a code: enter it on OpenAI’s page, and Mose finishes by itself.';

/** Plan limits read this recently are given again without asking the backend. */
export const PLAN_LIMITS_CACHE_MS = 60_000;

/** How a sign-in runs: OpenAI's page coming back to the callback port, or a code entered on OpenAI's page. */
export type SignInMethod = 'browser' | 'device';

/** How long the account's model list is kept: it changes with the plan or a Codex release, not by the minute. */
const MODELS_TTL_MS = 10 * 60_000;

export interface ChatGptAccountOptions {
  /** <stateDir>/chatgpt.json. */
  file: string;
  /** Where the sign-in's callback listens (MOSE_CHATGPT_CALLBACK_HOST). */
  callbackHost?: string;
  log(line: string): void;
  /** Tests: OpenAI's endpoints, the clock, and another callback port. */
  fetch?: typeof fetch;
  now?: () => number;
  callbackPort?: number;
  /** Tests: the wait between a device sign-in's polls. */
  deviceSleep?: DeviceSignInOptions['sleep'];
}

/** chatgpt.json: the tokens, or {} once signed out. */
class FileStore implements TokenStore {
  readonly #file: string;
  readonly #log: (line: string) => void;
  #tokens: ChatGptTokens | undefined;

  constructor(file: string, log: (line: string) => void) {
    this.#file = file;
    this.#log = log;
    this.#tokens = this.#load();
  }

  read() {
    return this.#tokens;
  }

  write(tokens: ChatGptTokens | undefined) {
    mkdirSync(dirname(this.#file), { recursive: true, mode: 0o700 });
    const temporary = `${this.#file}.${process.pid}.tmp`;
    try {
      writeFileSync(temporary, `${JSON.stringify(tokens ?? {}, null, 2)}\n`, { mode: 0o600 });
      renameSync(temporary, this.#file);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
    try {
      chmodSync(this.#file, 0o600);
    } catch {
      /* NTFS uses the profile ACL */
    }
    this.#tokens = tokens;
  }

  #load(): ChatGptTokens | undefined {
    let text: string;
    try {
      text = readFileSync(this.#file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.#log('[chatgpt] chatgpt.json could not be read');
      return undefined;
    }
    try {
      const value: unknown = JSON.parse(text);
      if (value && typeof value === 'object' && Object.keys(value).length === 0) return undefined;
      const tokens = savedTokens(value);
      if (!tokens) this.#log('[chatgpt] chatgpt.json is invalid; ignored');
      return tokens;
    } catch {
      this.#log('[chatgpt] chatgpt.json is invalid; ignored');
      return undefined;
    }
  }
}

export class ChatGptAccount {
  readonly session: ChatGptSession;
  readonly #options: ChatGptAccountOptions;
  readonly #store: FileStore;
  readonly #listeners = new Set<() => void>();
  #signIn: SignIn | DeviceSignIn | undefined;
  #error: string | undefined;
  /** The last limits read, for the account they are of; a read under way is shared. */
  #limits: { accountId: string; at: number; limits: PlanLimits } | undefined;
  #readingLimits: Promise<PlanLimits | undefined> | undefined;
  /** Whether a sign-in was there at the last change, to tell a sign-out apart from a token refresh. */
  #signedIn: boolean;
  /** The model list last read and when, for this sign-in (cleared on a sign-in or a sign-out). */
  #models: { list: Promise<ChatGptModel[]>; at: number } | undefined;

  constructor(options: ChatGptAccountOptions) {
    this.#options = options;
    this.#store = new FileStore(options.file, options.log);
    const store: TokenStore = {
      read: () => this.#store.read(),
      write: tokens => {
        this.#store.write(tokens);
        this.#changed();
      },
    };
    this.session = new ChatGptSession({
      backend: options.callbackPort ? { ...codexBackend, callbackPort: options.callbackPort } : codexBackend,
      store,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.now ? { now: options.now } : {}),
      log: options.log,
    });
    this.#signedIn = this.signedIn;
  }

  get signedIn(): boolean {
    return this.#store.read() !== undefined;
  }

  /** The tokens now, for the redactor. */
  secrets(): string[] {
    const tokens = this.#store.read();
    return tokens ? [tokens.accessToken, tokens.refreshToken, ...(tokens.idToken ? [tokens.idToken] : [])] : [];
  }

  state(): ChatGptState {
    const account = this.session.account();
    const signIn = this.#signIn;
    return {
      ...(account
        ? {
            account: {
              ...(account.email ? { email: account.email } : {}),
              ...(account.planType ? { planType: account.planType } : {}),
            },
          }
        : {}),
      ...(signIn ? { signIn: signInState(signIn) } : {}),
      ...(this.#error ? { error: this.#error } : {}),
    };
  }

  /** Called after every change: a sign-in, a sign-out, new tokens, a sign-in started or ended. */
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** chatgpt.signIn: a new sign-in; the page opens its url (browser) or shows its code (device). A device sign-in
   * OpenAI gives no code for ends at once, with its error in the state. */
  async startSignIn(method: SignInMethod = 'browser'): Promise<void> {
    const previous = this.#signIn;
    this.#signIn = undefined;
    previous?.cancel();
    // Its callback port is free again before the new one listens.
    await previous?.closed;
    this.#error = undefined;
    let signIn: SignIn | DeviceSignIn;
    try {
      signIn = method === 'device' ? await this.#startDevice() : await this.#startBrowser();
    } catch (error) {
      this.#failed(error);
      return;
    }
    this.#signIn = signIn;
    signIn.done.then(
      tokens => {
        if (this.#signIn !== signIn) return;
        this.#signIn = undefined;
        this.#options.log(`[chatgpt] Signed in${tokens.planType ? ` (${tokens.planType})` : ''}`);
        this.session.signedIn(tokens);
      },
      (error: unknown) => {
        if (this.#signIn !== signIn) return;
        this.#signIn = undefined;
        this.#failed(error);
      },
    );
    this.#changed();
  }

  async #startBrowser(): Promise<SignIn> {
    const signIn = await SignIn.start(this.session.backend, {
      listenHost: this.#options.callbackHost ?? '127.0.0.1',
      fetch: this.session.fetch,
      ...(this.#options.now ? { now: this.#options.now } : {}),
    });
    if (!signIn.listening) this.#options.log('[chatgpt] The sign-in callback port is taken: the address is pasted');
    return signIn;
  }

  #startDevice(): Promise<DeviceSignIn> {
    return DeviceSignIn.start(this.session.backend, {
      fetch: this.session.fetch,
      ...(this.#options.now ? { now: this.#options.now } : {}),
      ...(this.#options.deviceSleep ? { sleep: this.#options.deviceSleep } : {}),
    });
  }

  /** A sign-in that ended without tokens: its code is the state's error (a cancel is not an error). */
  #failed(error: unknown) {
    const code = error instanceof ChatGptAuthError ? error.code : 'exchange-failed';
    if (code !== 'cancelled') {
      this.#error = code;
      this.#options.log(`[chatgpt] The sign-in did not finish (${code})`);
    }
    this.#changed();
  }

  /** chatgpt.paste: the address the browser ended on. A ChatGptRefusal leaves the sign-in under way. */
  async paste(address: string): Promise<void> {
    const signIn = this.#signIn;
    if (!signIn) throw new ChatGptRefusal(PASTE_WORDS.cancelled);
    if (signIn instanceof DeviceSignIn) throw new ChatGptRefusal(DEVICE_PASTE);
    try {
      await signIn.paste(address);
    } catch (error) {
      const words = error instanceof ChatGptAuthError ? PASTE_WORDS[error.code] : undefined;
      if (words) throw new ChatGptRefusal(words);
      // Anything else ended the sign-in: chatgpt.state says why.
    }
  }

  cancel(): void {
    this.#signIn?.cancel();
  }

  /** chatgpt.signOut: the tokens are forgotten here (OpenAI has no revocation for this client). */
  signOut(): void {
    this.#signIn?.cancel();
    this.#error = undefined;
    if (this.signedIn) this.#options.log('[chatgpt] Signed out');
    // Asked for: not shown as a sign-in that ended by itself.
    this.#signedIn = false;
    this.#models = undefined;
    this.session.signOut();
  }

  /** The AI SDK model `id` on the account (each request finds its tokens then, so a later sign-in counts). */
  model(id: string): LanguageModel {
    return chatgptModel(this.session, id);
  }

  /** The account's models (read again after MODELS_TTL_MS); a list that cannot be read gives the fallback list. */
  models(): Promise<ChatGptModel[]> {
    const now = (this.#options.now ?? Date.now)();
    if (this.#models && now - this.#models.at < MODELS_TTL_MS) return this.#models.list;
    const list = listModels(this.session);
    const entry = { list, at: now };
    this.#models = entry;
    // A failure (signed out meanwhile) is not kept.
    list.catch(() => {
      if (this.#models === entry) this.#models = undefined;
    });
    return list;
  }

  /**
   * Settings → Usage: the plan's usage limits, undefined when signed out or they cannot be read (logged, without a
   * token). Read at most once a minute per account; reads at the same time share one request.
   */
  planLimits(): Promise<PlanLimits | undefined> {
    const account = this.session.account();
    if (!account) return Promise.resolve(undefined);
    const now = (this.#options.now ?? Date.now)();
    const cached = this.#limits;
    if (cached?.accountId === account.accountId && now - cached.at < PLAN_LIMITS_CACHE_MS)
      return Promise.resolve(cached.limits);
    this.#readingLimits ??= readPlanLimits(this.session, this.#options.now ? { now: this.#options.now } : {})
      .then(
        limits => {
          this.#limits = { accountId: account.accountId, at: now, limits };
          return limits;
        },
        (error: unknown) => {
          const why =
            error instanceof ChatGptAuthError ? error.code : error instanceof Error ? error.message : 'failed';
          this.#options.log(`[chatgpt] The plan's usage limits could not be read (${why})`);
          return undefined;
        },
      )
      .finally(() => {
        this.#readingLimits = undefined;
      });
    return this.#readingLimits;
  }

  /** Its tokens join the secrets kept out of what the model and pages see, as they change; every page gets
   * chatgpt.state on each change. */
  share(redactor: Pick<Redactor, 'add'>, broadcast: (message: ServerMessage) => void): void {
    const hide = () => {
      for (const secret of this.secrets()) redactor.add(secret);
    };
    hide();
    this.subscribe(() => {
      hide();
      broadcast({ t: 'chatgpt.state', ...this.state() });
    });
  }

  /** Ends a sign-in under way (host shutdown). */
  close(): void {
    this.#signIn?.cancel();
  }

  #changed() {
    const signedIn = this.signedIn;
    if (signedIn !== this.#signedIn) this.#models = undefined;
    if (!signedIn) this.#limits = undefined;
    if (this.#signedIn && !signedIn && !this.#error) this.#error = 'expired';
    this.#signedIn = signedIn;
    for (const listener of this.#listeners) {
      try {
        listener();
      } catch (error) {
        this.#options.log(`[chatgpt] ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
}

/** A sign-in under way as a page sees it: a device sign-in's page is where its code is entered. */
function signInState(signIn: SignIn | DeviceSignIn): NonNullable<ChatGptState['signIn']> {
  if (signIn instanceof DeviceSignIn)
    return { url: signIn.verifyUrl, listening: false, userCode: signIn.userCode, verifyUrl: signIn.verifyUrl };
  return { url: signIn.url, listening: signIn.listening };
}
