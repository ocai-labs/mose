import { type CandidateTrace, type DetectionEvidence, NeedsUser } from '../contracts.ts';
import { BrowserToolError } from './elements.ts';

export interface PageEvidence {
  url: string;
  title: string;
  text: string;
  password: boolean;
  challenge: boolean;
  status?: number;
  /** The elements the challenge and password checks looked at (pageEvidenceHelper), for the takeover log. */
  candidates?: CandidateTrace[];
}

/** Hostname only; URL parsing limits it to hostname characters, so it is safe in model and UI text. */
export function hostOf(source: string): string | undefined {
  try {
    return new URL(source).hostname || undefined;
  } catch {
    return undefined;
  }
}

const CHALLENGE_PATH = /(?:^|\/)(sorry|captcha|challenge)(?:\/|$)/i;
const CHALLENGE_TEXT =
  /\b(?:captcha|recaptcha|verify (?:that )?you(?:'re| are) (?:a )?human|complete the security check|checking your browser|verify your identity)\b/i;
const BLOCKED_TEXT =
  /unusual traffic|automated quer(?:y|ies)|access denied|request (?:has been )?blocked|too many requests|temporarily blocked/i;
const SIGN_IN_PATH = /(?:^|\/)(login|signin|sign-in|auth)(?:\/|$)/i;
const SIGN_IN_TEXT =
  /(?:sign in|log in|login) (?:is )?(?:required|to continue|to (?:view|access|see))|please (?:sign|log) in/i;

/** Pure heuristics: no network, retries, challenge interaction, or circumvention.
 * Only signals a human can resolve in the browser stop the agent; a bare HTTP error is httpError's. */
export function detectNeedsUser(page: PageEvidence): NeedsUser | undefined {
  // "This site is protected by reCAPTCHA and the Google Privacy Policy…" is a footer notice for an invisible check,
  // not a challenge for the user.
  const text = `${page.title}\n${page.text}`.replace(/\bprotected by (?:re|h)?captcha\b[^\n]*/gi, '');
  let path = '';
  let host = '';
  try {
    const url = new URL(page.url);
    path = url.pathname;
    host = url.hostname;
  } catch {
    /* about:blank */
  }
  const detail = { ...(host ? { host } : {}), ...(page.status ? { status: page.status } : {}) };
  const candidates = page.candidates ?? [];
  // The first rule that fires, and what it matched: the matches come from the patterns above, never other page text.
  const fired = (rule: DetectionEvidence['rule'], match?: RegExpExecArray | null): DetectionEvidence => ({
    rule,
    ...(match ? { match: (match[1] ?? match[0]).toLowerCase() } : {}),
    candidates,
  });
  const challengePath = CHALLENGE_PATH.exec(path);
  const challengeText = CHALLENGE_TEXT.exec(text);
  const challenge = page.challenge
    ? fired('element')
    : challengePath
      ? fired('path', challengePath)
      : challengeText
        ? fired('text', challengeText)
        : undefined;
  if (challenge) return new NeedsUser('captcha', 'The page requires human verification', detail, challenge);
  const blocked = BLOCKED_TEXT.exec(text);
  if (blocked) return new NeedsUser('blocked', 'The website blocked this request', detail, fired('text', blocked));
  const signInPath = SIGN_IN_PATH.exec(path);
  const signInText = SIGN_IN_TEXT.exec(text);
  const signIn = page.password
    ? fired('element')
    : signInPath
      ? fired('path', signInPath)
      : host === 'accounts.google.com'
        ? fired('host')
        : signInText
          ? fired('text', signInText)
          : page.status === 401
            ? fired('status')
            : undefined;
  if (signIn) return new NeedsUser('login_required', 'The website requires the user to sign in', detail, signIn);
  return undefined;
}

/**
 * Sites the user already handed the browser back over, for a CAPTCHA or block the agent had asked them to clear.
 * The user has looked at the page by then: if the same signal is still detected there, it is one they could not see
 * or do anything about, and asking again only loops take over → hand back → take over.
 * So for a while the tools work on that site as on any other page; the model sees the page as it is. Process-wide,
 * like element ids: each handback opens a new BrowserSession.
 */
export class HandedBackChecks {
  #until = new Map<string, number>();
  constructor(
    private readonly ttlMs = 30 * 60_000,
    private readonly now: () => number = Date.now,
  ) {}
  static #key(needs: NeedsUser): string | undefined {
    return (needs.reason === 'captcha' || needs.reason === 'blocked') && needs.detail.host
      ? `${needs.reason} ${needs.detail.host}`
      : undefined;
  }
  /** The user handed the browser back while the agent waited on `needs`. */
  add(needs: NeedsUser | undefined): void {
    const key = needs && HandedBackChecks.#key(needs);
    if (key) this.#until.set(key, this.now() + this.ttlMs);
  }
  /** True when `needs` is a signal the user already handed back over: not a reason to ask again. */
  has(needs: NeedsUser): boolean {
    const key = HandedBackChecks.#key(needs);
    const until = key ? this.#until.get(key) : undefined;
    if (until === undefined) return false;
    if (until > this.now()) return true;
    this.#until.delete(key!);
    return false;
  }
}

/**
 * A sign-in page is an ordinary failure, not a takeover: the model is told to ask the user to sign in themselves in
 * the browser. Meanwhile the model can look at the page, click and scroll, but no tool types into it, so the model
 * never types into a sign-in form itself.
 */
export class SignInPageError extends BrowserToolError {
  constructor(host: string | undefined) {
    super(
      `${host ?? 'The site'} shows a sign-in page. If the task needs it, call browser_login with this page's URL: the host signs in with a saved sign-in or asks the user on a secure card. Never type a password yourself. On this page you can look (browser_screenshot, browser_snapshot, browser_read_page), click and scroll, but no tool types into it; browser_navigate, browser_back and the tab tools work as usual.`,
    );
  }
}

const hints: [RegExp, string][] = [
  [/^(?:403|451)$/, 'the site refused this automated browser; try another entry URL on the site, or ask the user'],
  [/^(?:404|410)$/, 'the page does not exist; check the URL or navigate from the site home page'],
  [/^429$/, 'the site is rate limiting; wait before retrying, or ask the user'],
  [/^5\d\d$/, 'the server failed; retry later or try another URL'],
];
/** A bare HTTP error is an ordinary tool failure the model can react to, not a takeover. */
export function httpError(page: Pick<PageEvidence, 'url' | 'status'>): BrowserToolError | undefined {
  const status = page.status ?? 0;
  if (status < 400) return undefined;
  const hint =
    hints.find(([pattern]) => pattern.test(String(status)))?.[1] ??
    'the site returned an error; try another URL, or ask the user';
  return new BrowserToolError(`HTTP ${status} from ${hostOf(page.url) ?? 'the site'}: ${hint}`);
}

/** Chromium shows chrome-error:// for failed navigations; say why from the recorded request, never the page. */
export function errorPageError(navigation?: { url: string; status?: number; error?: string }): BrowserToolError {
  const status = httpError({
    url: navigation?.url ?? '',
    ...(navigation?.status ? { status: navigation.status } : {}),
  });
  if (status) return status;
  const host = navigation ? hostOf(navigation.url) : undefined;
  const code = navigation?.error && /^net::ERR_[A-Z0-9_]{1,64}$/.test(navigation.error) ? ` (${navigation.error})` : '';
  return new BrowserToolError(
    `Navigation${host ? ` to ${host}` : ''} failed${code}; the tab shows a browser error page. Retry once, try another URL, or ask the user`,
  );
}
