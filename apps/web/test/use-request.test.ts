import { describe, expect, it, vi } from 'vitest';

// No DOM here: a tiny hook runtime stands in for React, enough for useState, useEffect and useCallback.
const runtime = vi.hoisted(() => {
  let slots: unknown[] = [];
  let index = 0;
  let pending: (() => void)[] = [];
  let rerender = () => {};
  const changed = (before: unknown[] | undefined, after: unknown[] | undefined) =>
    !before || !after || before.length !== after.length || before.some((value, i) => !Object.is(value, after[i]));
  return {
    useState<T>(initial: T | (() => T)) {
      const i = index++;
      if (!(i in slots)) slots[i] = typeof initial === 'function' ? (initial as () => T)() : initial;
      const set = (next: T | ((previous: T) => T)) => {
        slots[i] = typeof next === 'function' ? (next as (previous: T) => T)(slots[i] as T) : next;
        rerender();
      };
      return [slots[i] as T, set] as const;
    },
    useCallback<T>(callback: T, deps: unknown[]) {
      const i = index++;
      const previous = slots[i] as { callback: T; deps: unknown[] } | undefined;
      if (!previous || changed(previous.deps, deps)) slots[i] = { callback, deps };
      return (slots[i] as { callback: T }).callback;
    },
    useEffect(effect: () => (() => void) | undefined, deps: unknown[]) {
      const i = index++;
      const previous = slots[i] as { deps: unknown[]; cleanup?: (() => void) | undefined } | undefined;
      if (previous && !changed(previous.deps, deps)) return;
      pending.push(() => {
        previous?.cleanup?.();
        slots[i] = { deps, cleanup: effect() };
      });
    },
    renderHook<T>(hook: () => T) {
      slots = [];
      let result!: T;
      let rendering = false;
      let dirty = false;
      const run = () => {
        if (rendering) {
          dirty = true;
          return;
        }
        rendering = true;
        do {
          dirty = false;
          index = 0;
          result = hook();
          const effects = pending;
          pending = [];
          for (const effect of effects) effect();
        } while (dirty);
        rendering = false;
      };
      rerender = run;
      run();
      return {
        get current() {
          return result;
        },
        /** Renders again, as when the store the hook reads changed. */
        rerender: run,
      };
    },
  };
});
vi.mock('react', () => ({
  useState: runtime.useState,
  useCallback: runtime.useCallback,
  useEffect: runtime.useEffect,
}));
// The page's state and session as the settings hooks read them; a test sets them, then rerenders.
const host = vi.hoisted(() => ({
  app: { link: 'open', settings: {} } as { link: string; settings: { state?: unknown } },
  session: { domains: { settings: { get: (): Promise<unknown> => Promise.resolve({}) } }, fail: (_text: string) => {} },
}));
vi.mock('@/lib/connection/context.ts', () => ({
  useServices: () => ({ session: host.session }),
  useAppState: <T>(select: (app: typeof host.app) => T) => select(host.app),
}));

const { useRequest } = await import('@/hooks/use-request.ts');
const { settingsAction, useSettings } = await import('@/hooks/use-settings.ts');
const { UnavailableError } = await import('@/lib/connection/domain.ts');
const settle = () => new Promise(done => setTimeout(done, 0));

describe('useRequest', () => {
  it('asks again on retry: the error clears while it loads, then the answer replaces it', async () => {
    const request = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error('The host did not answer'))
      .mockResolvedValueOnce('the list');
    const hook = runtime.renderHook(() => useRequest(request, []));
    await settle();
    expect(hook.current[0]).toEqual({ data: undefined, error: 'The host did not answer' });

    hook.current[2]();
    expect(hook.current[0]).toEqual({ data: undefined });
    expect(request).toHaveBeenCalledTimes(2);
    await settle();
    expect(hook.current[0]).toEqual({ data: 'the list' });
  });
  it('keeps what it had while a retry loads', async () => {
    const request = vi.fn<() => Promise<number>>().mockResolvedValueOnce(1).mockResolvedValueOnce(2);
    const hook = runtime.renderHook(() => useRequest(request, []));
    await settle();
    hook.current[2]();
    expect(hook.current[0]).toEqual({ data: 1 });
    await settle();
    expect(hook.current[0]).toEqual({ data: 2 });
  });
  it('asks nothing without a request, retry included', async () => {
    const hook = runtime.renderHook(() => useRequest<string>(undefined, []));
    hook.current[2]();
    await settle();
    expect(hook.current[0]).toEqual({});
  });
  it('says when the host has not built it, instead of an error', async () => {
    const request = vi.fn<() => Promise<string>>().mockRejectedValue(new UnavailableError('library', 'Not yet'));
    const hook = runtime.renderHook(() => useRequest(request, []));
    await settle();
    expect(hook.current[0]).toEqual({ unavailable: true });
  });
});

describe('useSettings', () => {
  const kept = { timeZone: 'UTC', defaultTimeZone: 'UTC', custom: false, remoteAccess: { state: 'off', busy: true } };
  it('asks once each time the link opens, also when settings were kept from before', async () => {
    const get = vi.fn(() => Promise.resolve<unknown>(kept));
    host.session.domains.settings.get = get;
    host.app = { link: 'open', settings: { state: kept } };
    const hook = runtime.renderHook(() => useSettings());
    expect(get).toHaveBeenCalledTimes(1);
    hook.rerender();
    expect(get).toHaveBeenCalledTimes(1);
    // The link drops: nothing is asked, and what was kept stays on screen.
    host.app = { ...host.app, link: 'connecting' };
    hook.rerender();
    expect(get).toHaveBeenCalledTimes(1);
    expect(hook.current.state).toBe(kept);
    // It opens again: the kept settings may be stale (busy), so they are asked for once more.
    host.app = { ...host.app, link: 'open' };
    hook.rerender();
    expect(get).toHaveBeenCalledTimes(2);
    hook.rerender();
    expect(get).toHaveBeenCalledTimes(2);
    await settle();
  });
  it('shows why they could not be read, or that the host has not built them, only when none were kept', async () => {
    host.session.domains.settings.get = () => Promise.reject(new Error('Request timed out'));
    host.app = { link: 'open', settings: { state: kept } };
    const withKept = runtime.renderHook(() => useSettings());
    await settle();
    expect(withKept.current).toMatchObject({ state: kept, unavailable: false, error: undefined });

    host.app = { link: 'open', settings: {} };
    const without = runtime.renderHook(() => useSettings());
    await settle();
    expect(without.current).toMatchObject({ state: undefined, unavailable: false, error: 'Request timed out' });

    host.session.domains.settings.get = () => Promise.reject(new UnavailableError('settings', 'Not yet'));
    const missing = runtime.renderHook(() => useSettings());
    await settle();
    expect(missing.current).toMatchObject({ unavailable: true, error: undefined });
  });
});

describe('a settings action', () => {
  it('shows a refusal as the failure toast, but not a domain the host has not built', async () => {
    const failed: string[] = [];
    const session = { fail: (text: string) => failed.push(text) };
    await settingsAction(session, Promise.reject(new UnavailableError('settings', 'Not yet')));
    expect(failed).toEqual([]);
    await settingsAction(session, Promise.reject(new Error('Not deleted')));
    expect(failed).toEqual(['Not deleted']);
    await settingsAction(session, Promise.resolve([]));
    expect(failed).toEqual(['Not deleted']);
  });
});
