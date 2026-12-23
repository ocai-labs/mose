// Signing in on a page (the host decides the flow, not the model). browser_login takes the page's URL and
// optionally a saved sign-in's id; the host then uses, in order:
// 1. the saved sign-in the model named, or the site's only one (several saved: the model gets their ids to pick);
// 2. none saved: the sign-in card, where the user saves one (used at once), signs in themselves, or declines;
// 3. the user's own hand (the runner's login with handoff: the browser waits for them, as for a CAPTCHA), only when
//    they chose it on the card, or when the model asks for it after a sign-in attempt on that site in this turn left a
//    step only the user can do (a code, a passkey). Before such an attempt a handoff is ignored and the host signs in.
// The password goes from the vault to the runner's login, which types it only into an https page of that site (plain
// http only on this machine: fillsPasswordOn); the model sees ids and usernames, never a password, and every tool
// output is redacted against the vault (shared/redact.ts).
// ui_request type credential is the same card for a password to fix after a failed attempt (requests/tools.ts).
import { z } from 'zod';
import { credentialText } from '../credentials/card.ts';
import type { CredentialVault } from '../credentials/vault.ts';
import { siteOf } from '../credentials/vault.ts';
import { type CardOutcome, expiredText, type RequestCards } from '../requests/cards.ts';
import { type HostTool, ToolError, type ToolOutcome, type TurnScope, textOutcome } from '../tools/host-tool.ts';
import type { AgentBrowser } from './agent-browser.ts';

/** The runner's login (packages/browser-tools login.ts): host only, never listed for the model. */
export const RUNNER_LOGIN = 'browser_login';

export const DECLINED =
  'The user chose not to give a sign-in. Do not ask again in this turn; continue without signing in, or tell the user what needs it.';
export const SEVERAL_SAVED =
  'Several sign-ins are saved for this site: call browser_login again with the credentialId to use.';
export const NOT_SAVED = 'The sign-in could not be saved; try again.';
export const PLAIN_HTTP =
  'The page is plain http, where anyone on the network could read a typed password, so no saved password is filled in here. Use the https address of the sign-in page if the site has one, or call browser_login with handoff: true so the user decides and signs in themselves.';

const URL_FIELD = 'The current page URL (the url of your last browser result); the sign-in is matched by its site.';

export interface SignInDeps {
  vault: Pick<CredentialVault, 'get' | 'list' | 'reveal'>;
  cards: Pick<RequestCards, 'open'>;
  browser: Pick<AgentBrowser, 'call'>;
}

type LoginInput = { url: string; credentialId?: string | undefined; handoff?: boolean | undefined };

export class SignIn {
  readonly #deps: SignInDeps;
  /** The turn of the last sign-in attempt, by conversation and site: a handoff is honoured only after one. */
  readonly #attempts = new Map<string, string>();

  constructor(deps: SignInDeps) {
    this.#deps = deps;
  }

  /** credentials_list and browser_login: offered with the browser tools only. */
  tools(): HostTool[] {
    const list: HostTool<{ url: string }> = {
      name: 'credentials_list',
      description: "List the user's saved sign-ins for the site of a URL: ids and usernames, never passwords.",
      inputSchema: z.object({ url: z.string().min(1).max(2048).describe(URL_FIELD) }),
      execute: async ({ url }) => {
        const site = pageSite(url);
        const credentials = this.#deps.vault
          .list(site)
          .map(({ id, username, lastUsedAt }) => ({ id, username, ...(lastUsedAt ? { lastUsedAt } : {}) }));
        return textOutcome(true, JSON.stringify({ site, credentials }));
      },
    };
    const login: HostTool<LoginInput> = {
      name: 'browser_login',
      description:
        "Sign in on the current page. The host fills and submits the form; you never see or type the password. Without credentialId it uses the site's saved sign-in, or shows the user a secure sign-in card when none is saved (the user can also choose there to sign in themselves).",
      inputSchema: z.object({
        url: z.string().min(1).max(2048).describe(URL_FIELD),
        credentialId: z
          .string()
          .max(64)
          .optional()
          .describe('A credentialId from credentials_list or ui_request type credential, when several are saved.'),
        handoff: z
          .boolean()
          .optional()
          .describe(
            'true: hand the browser to the user for a step only they can do (a code, a QR code, a passkey). It takes effect only after a sign-in attempt on this site in this turn; before one, the host signs in as without it.',
          ),
      }),
      execute: (input, { callId, scope }) => this.login(scope, callId, input),
    };
    return [list, login];
  }

  /** browser_login: the host's order (see the top of this file). */
  async login(scope: TurnScope, callId: string, { url, credentialId, handoff }: LoginInput): Promise<ToolOutcome> {
    const site = pageSite(url);
    const saved = this.#saved(site, credentialId);
    const attempt = `${scope.conversation}\n${site}`;
    if (handoff === true && this.#attempts.get(attempt) === scope.turnId) return this.#handOver(scope, url);
    // Counts as an attempt: the model may then hand the browser to the user, who decides for themselves.
    if (!fillsPasswordOn(url)) {
      this.#attempted(scope, attempt);
      return textOutcome(false, PLAIN_HTTP);
    }
    const use = saved ?? (await this.#choose(scope, callId, site));
    if (!('id' in use)) return use.outcome ?? this.#handOver(scope, url);
    this.#attempted(scope, attempt);
    let secret: { username: string; password: string };
    try {
      secret = this.#deps.vault.reveal(use.id);
    } catch (error) {
      throw new ToolError(error instanceof Error ? error.message : 'The saved sign-in could not be read.');
    }
    const outcome = await this.#deps.browser.call(scope, RUNNER_LOGIN, {
      url,
      site,
      username: secret.username,
      password: secret.password,
    });
    return withCredentialId(outcome, use.id);
  }

  /** A sign-in attempt on the site in this turn; the conversation's attempts of earlier turns are forgotten. */
  #attempted(scope: TurnScope, attempt: string) {
    for (const [key, turn] of this.#attempts)
      if (key.startsWith(`${scope.conversation}\n`) && turn !== scope.turnId) this.#attempts.delete(key);
    this.#attempts.set(attempt, scope.turnId);
  }

  /**
   * The sign-in to use when the model named none: the site's only saved one, else what the user saves on the card.
   * Otherwise what the model reads instead (several saved, the user's no, the card ended), or nothing: the user signs
   * in themselves.
   */
  async #choose(
    scope: TurnScope,
    callId: string,
    site: string,
  ): Promise<{ id: string } | { outcome: ToolOutcome | undefined }> {
    const known = this.#deps.vault.list(site);
    if (known.length > 1) {
      const credentials = known.map(({ id, username }) => ({ id, username }));
      return { outcome: textOutcome(true, JSON.stringify({ site, credentials, next: SEVERAL_SAVED })) };
    }
    if (known[0]) return known[0];
    const answer = await this.#ask(scope, callId, { site });
    if (answer.status !== 'answered') return { outcome: ended(answer) };
    if (answer.result.action !== 'save') return { outcome: undefined };
    const entry = this.#deps.vault.get(String(answer.result.credentialId));
    if (!entry) throw new ToolError(NOT_SAVED);
    return entry;
  }

  /** ui_request type credential: the sign-in card for the page's site, or a new password for a saved sign-in. */
  async card(scope: TurnScope, callId: string, { url, credentialId }: Omit<LoginInput, 'handoff'>) {
    const site = pageSite(url);
    const saved = this.#saved(site, credentialId);
    const outcome = await this.#ask(
      scope,
      callId,
      saved ? { site, username: saved.username, credentialId: saved.id } : { site },
    );
    if (outcome.status !== 'answered') return ended(outcome);
    if (outcome.result.action !== 'save') {
      scope.markBrowserUsed();
      return this.#handOver(scope, url);
    }
    return textOutcome(
      true,
      JSON.stringify({
        credentialId: outcome.result.credentialId,
        username: outcome.result.username,
        next: 'Call browser_login with this credentialId.',
      }),
    );
  }

  #saved(site: string, credentialId: string | undefined) {
    if (!credentialId) return undefined;
    const saved = this.#deps.vault.get(credentialId);
    if (!saved) throw new ToolError('Unknown credentialId; call credentials_list for the current ids.');
    if (saved.site !== site)
      throw new ToolError(
        `That sign-in is for ${saved.site}, but the page is on ${site}; it is not used on another site.`,
      );
    return saved;
  }

  #ask(scope: TurnScope, callId: string, card: { site: string; username?: string; credentialId?: string }) {
    return this.#deps.cards.open(scope, callId, {
      type: 'credential',
      params: { ...card },
      text: credentialText(card),
    });
  }

  /** The user signs in themselves: the runner's login with handoff makes the browser wait for them. */
  #handOver(scope: TurnScope, url: string) {
    return this.#deps.browser.call(scope, RUNNER_LOGIN, { url, handoff: true });
  }
}

/**
 * A saved password is typed only into an https page, or a plain http one on this machine (a local app): over plain
 * http anyone on the network could read it. The runner's login checks the tab's own address the same way.
 */
export function fillsPasswordOn(url: string): boolean {
  try {
    const { protocol, hostname } = new URL(url);
    return protocol === 'https:' || (protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(hostname));
  } catch {
    return false;
  }
}

/** The site of the page URL the model gave; a ToolError for anything but http(s). */
function pageSite(url: string): string {
  const site = /^https?:\/\//i.test(url) ? siteOf(url) : undefined;
  if (!site) throw new ToolError('url must be the current page URL (http or https).');
  return site;
}

/** A card that ended without a sign-in: declined, or expired (Stop, a user message, no answer in time). */
function ended(outcome: Exclude<CardOutcome, { status: 'answered' }>): ToolOutcome {
  if (outcome.status === 'declined') return textOutcome(true, DECLINED);
  return textOutcome(false, expiredText(outcome.why), outcome.why === 'stopped' ? 'cancelled' : undefined);
}

/** The runner's result with the sign-in's id, so a wrong password can be fixed on the card (ui_request). */
function withCredentialId(outcome: ToolOutcome, credentialId: string): ToolOutcome {
  const [first, ...rest] = outcome.content;
  if (first?.type !== 'text') return outcome;
  try {
    const value: unknown = JSON.parse(first.text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return outcome;
    return { ...outcome, content: [{ type: 'text', text: JSON.stringify({ ...value, credentialId }) }, ...rest] };
  } catch {
    return outcome;
  }
}
