// Settings → Browser: the choice becomes Chromium policies (DuckDuckGo by default, Google, Bing or a custom %s
// address, and a home page), a custom address must be http(s) with %s, the choice survives a restart, the policy is
// written into the box on each change, and Chromium restarts only once the agent is idle.
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServerMessage } from '@mose/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type BrowserChoice,
  BrowserSettingError,
  browserPolicy,
  browserUrl,
  composePolicyBox,
  mergeBrowser,
  type PolicyWrite,
  storedBrowser,
  syncBrowserSettings,
} from '../../src/browser/policy.ts';
import { ApplyWhenIdle, agentBusy } from '../../src/server/apply-when-idle.ts';
import { hostSettings } from '../../src/server/host-settings.ts';
import { SettingsRefusal, UserSettings } from '../../src/server/settings.ts';

const dir = () => mkdtempSync(join(tmpdir(), 'mose-browser-policy-'));

afterEach(() => {
  vi.useRealTimers();
});

describe('the browser policy', () => {
  it('names each engine, DuckDuckGo by default, and the new tab page when there is no home page', () => {
    expect(browserPolicy({ search: 'duckduckgo' })).toEqual({
      DefaultSearchProviderEnabled: true,
      DefaultSearchProviderName: 'DuckDuckGo',
      DefaultSearchProviderSearchURL: 'https://duckduckgo.com/?q={searchTerms}',
      DefaultSearchProviderSuggestURL: 'https://duckduckgo.com/ac/?q={searchTerms}&type=list',
      HomepageIsNewTabPage: true,
    });
    expect(browserPolicy({ search: 'google' })).toMatchObject({
      DefaultSearchProviderName: 'Google',
      DefaultSearchProviderSearchURL: 'https://www.google.com/search?q={searchTerms}',
    });
    expect(browserPolicy({ search: 'bing' })).toMatchObject({
      DefaultSearchProviderName: 'Bing',
      DefaultSearchProviderSearchURL: 'https://www.bing.com/search?q={searchTerms}',
    });
  });

  it('puts {searchTerms} where a custom address has %s, named after its host, and opens the home page', () => {
    expect(
      browserPolicy({
        search: 'custom',
        searchUrl: 'https://www.find.example/s?q=%s&x=1',
        homePage: 'https://n.example/',
      }),
    ).toEqual({
      DefaultSearchProviderEnabled: true,
      DefaultSearchProviderName: 'find.example',
      DefaultSearchProviderSearchURL: 'https://www.find.example/s?q={searchTerms}&x=1',
      HomepageIsNewTabPage: false,
      HomepageLocation: 'https://n.example/',
      NewTabPageLocation: 'https://n.example/',
    });
  });
});

describe('browser addresses', () => {
  it('takes http and https addresses; a search address needs %s', () => {
    expect(browserUrl(' https://find.example/?q=%s ', true)).toBe('https://find.example/?q=%s');
    expect(browserUrl('http://intranet.example/', false)).toBe('http://intranet.example/');
    for (const [value, search, message] of [
      ['https://find.example/', true, /must contain %s/],
      ['javascript:alert(1)//%s', true, /http:\/\/ or https:\/\//],
      ['file:///etc/passwd', false, /http:\/\/ or https:\/\//],
      ['chrome://settings', false, /http:\/\/ or https:\/\//],
      ['not a url', false, /not a web address/],
      ['', false, /empty/],
      [`https://a.example/${'x'.repeat(3000)}`, false, /too long/],
      [42, false, /empty/],
    ] as const)
      expect(() => browserUrl(value, search)).toThrow(message);
  });

  it('stores only what differs from the defaults, and a custom engine needs its address', () => {
    expect(mergeBrowser({}, { search: 'duckduckgo' })).toEqual({});
    expect(mergeBrowser({}, { search: 'bing' })).toEqual({ search: 'bing' });
    expect(() => mergeBrowser({}, { search: 'custom' })).toThrow(BrowserSettingError);
    const custom = mergeBrowser({}, { search: 'custom', searchUrl: 'https://f.example/?q=%s' });
    expect(custom).toEqual({ search: 'custom', searchUrl: 'https://f.example/?q=%s' });
    // The address belongs to the custom engine alone.
    expect(mergeBrowser(custom, { search: 'google' })).toEqual({ search: 'google' });
    expect(mergeBrowser({ homePage: 'https://a.example/' }, { homePage: null })).toEqual({});
    expect(mergeBrowser({ homePage: 'https://a.example/' }, { homePage: '' })).toEqual({});
    expect(() => mergeBrowser({}, { search: 'yahoo' as never })).toThrow(/Google, Bing, DuckDuckGo or Custom/);
  });

  it('drops what is wrong in settings.json', () => {
    expect(storedBrowser({ search: 'custom', searchUrl: 'ftp://x/%s', homePage: 'https://a.example/' })).toEqual({
      homePage: 'https://a.example/',
    });
    expect(storedBrowser({ search: 'duckduckgo' })).toBeUndefined();
    expect(storedBrowser({ search: 'nope', homePage: 'javascript:x' })).toBeUndefined();
    expect(storedBrowser('google')).toBeUndefined();
  });
});

describe('the saved browser settings', () => {
  it('survive a restart, and a refused change saves nothing', () => {
    const file = join(dir(), 'settings.json');
    const settings = new UserSettings(file);
    expect(settings.browser()).toEqual({ search: 'duckduckgo' });
    settings.set({
      browser: { search: 'custom', searchUrl: 'https://f.example/?q=%s', homePage: 'https://n.example/' },
    });
    const again = new UserSettings(file);
    expect(again.browser()).toEqual({
      search: 'custom',
      searchUrl: 'https://f.example/?q=%s',
      homePage: 'https://n.example/',
    });
    expect(() => again.set({ timeZone: 'Asia/Tokyo', browser: { homePage: 'file:///etc/passwd' } })).toThrow(
      SettingsRefusal,
    );
    expect(new UserSettings(file).browser().homePage).toBe('https://n.example/');
    expect(JSON.parse(readFileSync(file, 'utf8'))).not.toHaveProperty('timeZone');
    // Back to the defaults: nothing stored.
    again.set({ browser: { search: 'duckduckgo', homePage: null } });
    expect(JSON.parse(readFileSync(file, 'utf8'))).not.toHaveProperty('browser');
    writeFileSync(file, JSON.stringify({ browser: { search: 'bing', homePage: 'chrome://x' } }));
    expect(new UserSettings(file).browser()).toEqual({ search: 'bing' });
  });
});

describe('the box’s policy file', () => {
  it('goes through the files service and restarts Chromium keeping its tabs', async () => {
    const calls: { args: string[]; input?: string | undefined }[] = [];
    let stdout = 'changed\n';
    const box = composePolicyBox({
      run: async (args, options) => {
        calls.push({ args, input: options?.input });
        return { code: 0, stdout, stderr: '' };
      },
    });
    expect(await box.write('{}\n')).toBe('changed');
    expect(calls[0]).toEqual({ args: ['exec', '-T', 'files', 'node', '/app/policy.mjs'], input: '{}\n' });
    stdout = 'something else';
    expect(await box.write('{}\n')).toBe('failed');
    expect(await box.restart()).toBe(true);
    expect(calls.at(-1)!.args).toEqual([
      'exec',
      '-T',
      'browser',
      'node',
      '/app/browser.mjs',
      '--restart-browser',
      '--keep-tabs',
    ]);
  });
});

/** A settings source and a box that record what happened. */
function syncHarness(answers: PolicyWrite[]) {
  let choice: BrowserChoice = { search: 'duckduckgo' };
  const listeners = new Set<() => void>();
  const written: string[] = [];
  const applied: string[] = [];
  const pending: boolean[] = [];
  const idleListeners = new Set<(component: string, pending: boolean) => void>();
  const sync = syncBrowserSettings({
    settings: {
      browser: () => choice,
      subscribe: listener => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      setBrowserPending: on => pending.push(on),
    },
    box: {
      write: async text => {
        written.push(text);
        return answers.shift() ?? 'unchanged';
      },
    },
    idle: {
      applyWhenIdle: component => applied.push(component),
      subscribe: listener => {
        idleListeners.add(listener);
        return () => idleListeners.delete(listener);
      },
    },
    retryMs: 1000,
  });
  return {
    sync,
    written,
    applied,
    pending,
    change(next: BrowserChoice) {
      choice = next;
      for (const listener of listeners) listener();
    },
    idleSays: (on: boolean) => {
      for (const listener of idleListeners) listener('browser', on);
    },
  };
}

describe('keeping the box on the saved settings', () => {
  it('writes at the start and on each change, and asks for a restart only when the file changed', async () => {
    const h = syncHarness(['unchanged', 'changed']);
    expect(await h.sync.sync()).toBe('unchanged');
    expect(h.applied).toEqual([]);
    h.change({ search: 'bing', homePage: 'https://n.example/' });
    await vi.waitFor(() => expect(h.applied).toEqual(['browser']));
    expect(JSON.parse(h.written[1]!)).toMatchObject({ DefaultSearchProviderName: 'Bing' });
    // Another settings change that leaves the policy as it is writes nothing.
    h.change({ search: 'bing', homePage: 'https://n.example/' });
    await Promise.resolve();
    expect(h.written).toHaveLength(2);
    // The wait shows on Settings while the restart is pending.
    h.idleSays(true);
    h.idleSays(false);
    expect(h.pending).toEqual([true, false]);
    h.sync.close();
  });

  it('tries a failed write again later', async () => {
    vi.useFakeTimers();
    const h = syncHarness(['failed', 'changed']);
    expect(await h.sync.sync()).toBe('failed');
    expect(h.applied).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.written).toHaveLength(2);
    expect(h.applied).toEqual(['browser']);
    h.sync.close();
  });
});

describe('restarting when idle', () => {
  it('waits while the agent is busy, merges requests into one restart, and says when it is done', async () => {
    vi.useFakeTimers();
    let busy: string | undefined = 'a turn is running';
    const restarts: number[] = [];
    const events: [string, boolean][] = [];
    const idle = new ApplyWhenIdle({
      busy: () => busy,
      restarts: { browser: async () => (restarts.push(Date.now()), true) },
      pollMs: 100,
    });
    idle.subscribe((component, pending) => events.push([component, pending]));
    idle.applyWhenIdle('browser', 'browser settings changed');
    idle.applyWhenIdle('browser', 'browser settings changed again');
    await vi.advanceTimersByTimeAsync(1000);
    expect(restarts).toEqual([]);
    expect(idle.pending('browser')).toBe(true);
    busy = undefined;
    await vi.advanceTimersByTimeAsync(100);
    expect(restarts).toHaveLength(1);
    expect(idle.pending('browser')).toBe(false);
    expect(events).toEqual([
      ['browser', true],
      ['browser', false],
    ]);
    idle.close();
  });

  it('tries a failed restart again later', async () => {
    vi.useFakeTimers();
    const answers = [false, true];
    let tries = 0;
    const idle = new ApplyWhenIdle({
      busy: () => undefined,
      restarts: { browser: async () => (tries++, answers.shift()!) },
      pollMs: 100,
      retryMs: 5000,
    });
    idle.applyWhenIdle('browser', 'changed');
    await vi.advanceTimersByTimeAsync(10);
    expect(tries).toBe(1);
    expect(idle.pending('browser')).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(tries).toBe(2);
    expect(idle.pending('browser')).toBe(false);
    idle.close();
  });

  it('counts a turn, a takeover and a scheduled run due within a minute as busy', () => {
    const now = Date.parse('2026-12-13T10:00:00Z');
    const quiet = { conversations: [{ busy: false }], holder: 'agent', schedules: [] };
    expect(agentBusy(quiet, now)).toBeUndefined();
    expect(agentBusy({ ...quiet, conversations: [{ busy: false }, { busy: true }] }, now)).toBe('a turn is running');
    expect(agentBusy({ ...quiet, holder: 'user' }, now)).toBe('the browser is taken over');
    const at = (ms: number) => new Date(now + ms).toISOString();
    expect(agentBusy({ ...quiet, schedules: [{ status: 'active', nextAt: at(30_000) }] }, now)).toBe(
      'a scheduled run is due',
    );
    expect(agentBusy({ ...quiet, schedules: [{ status: 'active', nextAt: at(120_000) }] }, now)).toBeUndefined();
    expect(agentBusy({ ...quiet, schedules: [{ status: 'paused', nextAt: at(30_000) }] }, now)).toBeUndefined();
  });
});

describe('Settings → Browser on the host', () => {
  it('saves, writes the policy, shows "applies when idle" and restarts Chromium once the agent is idle', async () => {
    vi.useFakeTimers();
    const sent: ServerMessage[] = [];
    const written: string[] = [];
    let restarts = 0;
    let busy: string | undefined = 'a turn is running';
    const stateDir = dir();
    const domain = hostSettings({
      config: { stateDir, port: 8787, listen: '0.0.0.0' },
      broadcast: message => sent.push(message),
      log: () => {},
      browserBox: {
        write: async text => {
          const changed = written.at(-1) !== text;
          written.push(text);
          return changed ? 'changed' : 'unchanged';
        },
        restart: async () => (restarts++, true),
      },
      busy: () => busy,
    });
    // The start writes the defaults; Chromium restarts once the agent is idle.
    await vi.advanceTimersByTimeAsync(10);
    expect(JSON.parse(written[0]!)).toMatchObject({ DefaultSearchProviderName: 'DuckDuckGo' });
    expect(domain.settings.state().browser).toEqual({ search: 'duckduckgo', pending: true });
    busy = undefined;
    await vi.advanceTimersByTimeAsync(6000);
    expect(restarts).toBe(1);
    expect(domain.settings.state().browser).toEqual({ search: 'duckduckgo' });

    busy = 'a turn is running';
    domain.settings.set({ browser: { search: 'google', homePage: 'https://n.example/' } });
    await vi.advanceTimersByTimeAsync(6000);
    expect(JSON.parse(written.at(-1)!)).toMatchObject({
      DefaultSearchProviderName: 'Google',
      HomepageLocation: 'https://n.example/',
    });
    expect(sent.at(-1)).toMatchObject({
      t: 'settings',
      browser: { search: 'google', homePage: 'https://n.example/', pending: true },
    });
    expect(restarts).toBe(1);
    busy = undefined;
    await vi.advanceTimersByTimeAsync(6000);
    expect(restarts).toBe(2);
    expect(sent.at(-1)).toMatchObject({ browser: { search: 'google', homePage: 'https://n.example/' } });
    expect(sent.at(-1)).not.toHaveProperty('browser.pending');
    await domain.close();
    // A restart of the host keeps the choice.
    expect(new UserSettings(join(stateDir, 'settings.json')).browser()).toEqual({
      search: 'google',
      homePage: 'https://n.example/',
    });
  });
});
