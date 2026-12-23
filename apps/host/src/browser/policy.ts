// Settings → Browser reaches the box's Chromium as a second managed policy file. The browser image keeps its fixed box.json; /etc/chromium/policies/managed/user.json
// links into the browser-policy volume, which the browser mounts read-only and the host writes through the files
// service (`exec … node /app/policy.mjs`, which takes these policies only). Chromium reads policy files when it starts,
// so a changed file means a restart, which waits until the agent is idle (server/apply-when-idle.ts).
import type { BrowserSettings, SearchEngine } from '@mose/protocol';
import type { BoxCompose } from '../box/compose.ts';
import type { ApplyWhenIdle } from '../server/apply-when-idle.ts';

/** The saved choice: the engine (searchUrl for custom, %s where the words go) and the home page (absent: new tab). */
export type BrowserChoice = Omit<BrowserSettings, 'pending'>;

export const BROWSER_DEFAULTS: BrowserChoice = { search: 'duckduckgo' };
export const SEARCH_ENGINES: readonly SearchEngine[] = ['duckduckgo', 'google', 'bing', 'custom'];
export const MAX_BROWSER_URL = 2048;

const ENGINES: Record<Exclude<SearchEngine, 'custom'>, { name: string; search: string; suggest: string }> = {
  duckduckgo: {
    name: 'DuckDuckGo',
    search: 'https://duckduckgo.com/?q={searchTerms}',
    suggest: 'https://duckduckgo.com/ac/?q={searchTerms}&type=list',
  },
  google: {
    name: 'Google',
    search: 'https://www.google.com/search?q={searchTerms}',
    suggest: 'https://www.google.com/complete/search?client=chrome&q={searchTerms}',
  },
  bing: {
    name: 'Bing',
    search: 'https://www.bing.com/search?q={searchTerms}',
    suggest: 'https://www.bing.com/osjson.aspx?query={searchTerms}',
  },
};

/**
 * The Chromium policies for these settings. DuckDuckGo, the default, is written out too, so the file always says
 * what Chromium does. A custom address has %s where Chromium wants {searchTerms}.
 */
export function browserPolicy(settings: BrowserChoice): Record<string, unknown> {
  const custom = settings.search === 'custom' ? settings.searchUrl : undefined;
  const engine = ENGINES[settings.search === 'custom' ? 'duckduckgo' : settings.search];
  const policy: Record<string, unknown> = custom
    ? {
        DefaultSearchProviderEnabled: true,
        DefaultSearchProviderName: hostName(custom),
        DefaultSearchProviderSearchURL: custom.replaceAll('%s', '{searchTerms}'),
      }
    : {
        DefaultSearchProviderEnabled: true,
        DefaultSearchProviderName: engine.name,
        DefaultSearchProviderSearchURL: engine.search,
        DefaultSearchProviderSuggestURL: engine.suggest,
      };
  if (settings.homePage) {
    policy.HomepageIsNewTabPage = false;
    policy.HomepageLocation = settings.homePage;
    policy.NewTabPageLocation = settings.homePage;
  } else policy.HomepageIsNewTabPage = true;
  return policy;
}

function hostName(url: string): string {
  try {
    return new URL(url.replaceAll('%s', 'x')).hostname.replace(/^www\./, '') || 'Custom';
  } catch {
    return 'Custom';
  }
}

/** A wrong browser setting, worded for the page. */
export class BrowserSettingError extends Error {}

/** An http or https address of at most 2 KB; with `search`, one that holds %s where the search words go. */
export function browserUrl(value: unknown, search: boolean): string {
  const name = search ? 'The search address' : 'The home page';
  if (typeof value !== 'string' || !value.trim()) throw new BrowserSettingError(`${name} is empty.`);
  const text = value.trim();
  if (text.length > MAX_BROWSER_URL) throw new BrowserSettingError(`${name} is too long.`);
  if (search && !text.includes('%s'))
    throw new BrowserSettingError('The search address must contain %s where the search words go.');
  let url: URL;
  try {
    url = new URL(search ? text.replaceAll('%s', 'mose') : text);
  } catch {
    throw new BrowserSettingError(`${name} is not a web address.`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new BrowserSettingError(`${name} must start with http:// or https://.`);
  return text;
}

/** What settings.set may change: homePage null or '' is the new tab page. */
export interface BrowserChange {
  search?: SearchEngine | undefined;
  searchUrl?: string | undefined;
  homePage?: string | null | undefined;
}

/**
 * Merges a change into the saved fields: what to store (defaults left out). Throws a BrowserSettingError on a wrong
 * one; a custom engine needs its address, which belongs to it alone.
 */
export function mergeBrowser(saved: Partial<BrowserChoice>, change: BrowserChange): Partial<BrowserChoice> {
  const next: Partial<BrowserChoice> = { ...saved };
  if (change.search !== undefined) {
    if (!SEARCH_ENGINES.includes(change.search))
      throw new BrowserSettingError('The search engine must be Google, Bing, DuckDuckGo or Custom.');
    next.search = change.search;
  }
  if (change.searchUrl !== undefined) next.searchUrl = browserUrl(change.searchUrl, true);
  if (next.search === 'custom' && !next.searchUrl)
    throw new BrowserSettingError('A custom search engine needs its address.');
  if (next.search !== 'custom') delete next.searchUrl;
  if (next.search === BROWSER_DEFAULTS.search) delete next.search;
  if (change.homePage !== undefined) {
    if (change.homePage === null || change.homePage === '') delete next.homePage;
    else next.homePage = browserUrl(change.homePage, false);
  }
  return next;
}

/** The valid part of what settings.json holds; anything wrong is dropped (the default applies). */
export function storedBrowser(value: unknown): Partial<BrowserChoice> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  const kept: Partial<BrowserChoice> = {};
  const attempt = (apply: () => void) => {
    try {
      apply();
    } catch {
      /* dropped */
    }
  };
  if (input.search === 'custom')
    attempt(() => Object.assign(kept, { search: 'custom', searchUrl: browserUrl(input.searchUrl, true) }));
  else if (SEARCH_ENGINES.includes(input.search as SearchEngine) && input.search !== BROWSER_DEFAULTS.search)
    kept.search = input.search as SearchEngine;
  if (input.homePage !== undefined) attempt(() => (kept.homePage = browserUrl(input.homePage, false)));
  return Object.keys(kept).length ? kept : undefined;
}

export type PolicyWrite = 'changed' | 'unchanged' | 'failed';

/** The box's side: write the policy file (through the files service), and restart Chromium. */
export interface BrowserPolicyBox {
  write(text: string): Promise<PolicyWrite>;
  restart(): Promise<boolean>;
}

/**
 * The box's policy file through `compose exec … files node /app/policy.mjs`, and a Chromium restart that keeps its
 * tabs (browser.mjs --restart-browser --keep-tabs: cookies are saved, the open pages come back).
 */
export function composePolicyBox(compose: Pick<BoxCompose, 'run'>): BrowserPolicyBox {
  return {
    write: async text => {
      const result = await compose.run(['exec', '-T', 'files', 'node', '/app/policy.mjs'], {
        input: text,
        timeoutMs: 15_000,
      });
      const answer = result.stdout.trim();
      return result.code === 0 && (answer === 'changed' || answer === 'unchanged') ? answer : 'failed';
    },
    restart: async () =>
      (
        await compose.run(['exec', '-T', 'browser', 'node', '/app/browser.mjs', '--restart-browser', '--keep-tabs'], {
          timeoutMs: 60_000,
        })
      ).code === 0,
  };
}

/** The settings side the sync reads: the saved choice, its changes, and the "Applies when idle" mark. */
export interface BrowserSettingsSource {
  browser(): BrowserChoice;
  subscribe(listener: () => void): () => void;
  setBrowserPending(pending: boolean): void;
}

/**
 * Keeps the box's Chromium on the saved browser settings: writes the policy on `sync()` (the host's start) and on
 * every change, restarts Chromium when the agent is next idle if the file changed, and shows that wait on Settings.
 * A write that fails (the box is not up) is tried again every `retryMs`. Writes queue; each writes the settings
 * current at its turn, and one the box already holds costs one compare there.
 */
export function syncBrowserSettings(options: {
  settings: BrowserSettingsSource;
  box: Pick<BrowserPolicyBox, 'write'>;
  idle: Pick<ApplyWhenIdle, 'applyWhenIdle' | 'subscribe'>;
  retryMs?: number;
  log?: (line: string) => void;
}) {
  const { settings, box, idle } = options;
  const log = options.log ?? (() => {});
  let retry: ReturnType<typeof setTimeout> | undefined;
  let failing = false;
  let closed = false;
  let queue: Promise<PolicyWrite> = Promise.resolve('unchanged');
  let written: string | undefined;
  const write = (check: boolean) => {
    queue = queue.then(async () => {
      const text = `${JSON.stringify(browserPolicy(settings.browser()), null, 2)}\n`;
      if (!check && text === written) return 'unchanged';
      const result = await box.write(text);
      written = result === 'failed' ? undefined : text;
      return result;
    });
    return queue;
  };
  const sync = async (check: boolean): Promise<PolicyWrite> => {
    clearTimeout(retry);
    retry = undefined;
    const result = await write(check);
    if (closed) return result;
    if (result === 'failed') {
      if (!failing) log('[browser] Could not write the browser settings into the box; trying again every minute');
      failing = true;
      retry = setTimeout(() => void sync(true), options.retryMs ?? 60_000);
      retry.unref?.();
      return result;
    }
    if (failing) log('[browser] Browser settings written into the box');
    failing = false;
    if (result === 'changed') idle.applyWhenIdle('browser', 'browser settings changed');
    return result;
  };
  const unsubscribeIdle = idle.subscribe((component, pending) => {
    if (component === 'browser') settings.setBrowserPending(pending);
  });
  const unsubscribeSettings = settings.subscribe(() => {
    if (!failing) void sync(false);
  });
  return {
    /** Writes the policy and compares with the box's copy: at the host's start. */
    sync: () => sync(true),
    close() {
      closed = true;
      clearTimeout(retry);
      unsubscribeIdle();
      unsubscribeSettings();
    },
  };
}
