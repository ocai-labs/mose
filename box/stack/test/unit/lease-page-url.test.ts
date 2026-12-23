import { expect, it } from 'vitest';
import { leasePageUrlMatches, NavigationWatch } from '../../src/console-rules.ts';

it('permits navigate/back out of an error document while input stays on the same HTTP(S) origin', () => {
  const error = 'chrome-error://chromewebdata/';
  const history = 'https://fixture.test:9999/';
  for (const kind of ['navigate', 'back', 'tab_switch']) {
    expect(leasePageUrlMatches(kind, error, history)).toBe(true);
    expect(leasePageUrlMatches(kind, error, undefined)).toBe(false);
  }
  for (const kind of ['mouse', 'wheel', 'text', 'key', undefined]) {
    expect(leasePageUrlMatches(kind, error, history)).toBe(false);
    expect(leasePageUrlMatches(kind, history, history)).toBe(true);
    // pushState/replaceState between the agent's URL read and the input: same site, same target.
    expect(leasePageUrlMatches(kind, history, 'https://fixture.test:9999/search?tfs=CBw')).toBe(true);
    for (const other of ['https://fixture.test/', 'http://fixture.test:9999/', 'https://evil.test:9999/', error]) {
      expect(leasePageUrlMatches(kind, history, other)).toBe(false);
    }
    expect(leasePageUrlMatches(kind, 'not a url', history)).toBe(false);
    expect(leasePageUrlMatches(kind, 'about:blank', 'about:blank')).toBe(false);
  }
});

it('finishes a navigation at its own DOMContentLoaded or at a loader that replaced it', () => {
  const watch = new NavigationWatch();
  watch.event('init', 'old');
  watch.event('DOMContentLoaded', 'old');
  const since = watch.mark();
  expect(watch.done(since, 'nav')).toBe(false);
  // A late event of the previous document does not count.
  watch.event('DOMContentLoaded', 'old');
  expect(watch.done(since, 'nav')).toBe(false);
  // The requested document runs location.replace before DOMContentLoaded: a second loader commits.
  watch.event('init', 'nav');
  watch.event('init', 'replacement');
  expect(watch.done(since, 'nav')).toBe(false);
  watch.event('DOMContentLoaded', 'replacement');
  expect(watch.done(since, 'nav')).toBe(true);
  // The plain case, and a same-document navigation without a loader.
  const next = watch.mark();
  watch.event('init', 'direct');
  watch.event('DOMContentLoaded', 'direct');
  expect(watch.done(next, 'direct')).toBe(true);
  expect(watch.done(watch.mark(), undefined)).toBe(true);
});
