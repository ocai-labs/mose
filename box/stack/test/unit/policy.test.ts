// The browser's second policy file (docker/policy.mjs): only the search engine and home page policies, each checked,
// and a write that says whether the file changed.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkPolicy, writePolicy } from '../../docker/policy.mjs';

const search = {
  DefaultSearchProviderEnabled: true,
  DefaultSearchProviderName: 'Bing',
  DefaultSearchProviderSearchURL: 'https://www.bing.com/search?q={searchTerms}',
  DefaultSearchProviderSuggestURL: 'https://www.bing.com/osjson.aspx?query={searchTerms}',
  HomepageIsNewTabPage: false,
  HomepageLocation: 'https://news.example/',
  NewTabPageLocation: 'https://news.example/',
};

describe('the browser policy file', () => {
  it('takes the search engine and home page policies', () => {
    expect(checkPolicy(search)).toBe(`${JSON.stringify(search, null, 2)}\n`);
    expect(checkPolicy({ ...search, HomepageIsNewTabPage: true })).not.toBeInstanceOf(Error);
  });

  it('refuses any other policy, and addresses that are not http(s)', () => {
    for (const bad of [
      { ...search, ExtensionInstallForcelist: ['x'] },
      { ...search, ProxyMode: 'fixed_servers' },
      { ...search, HomepageLocation: 'javascript:alert(1)' },
      { ...search, NewTabPageLocation: 'file:///etc/passwd' },
      { ...search, DefaultSearchProviderSearchURL: 'https://www.bing.com/search' },
      { ...search, DefaultSearchProviderSearchURL: 'chrome://settings/?q={searchTerms}' },
      { ...search, DefaultSearchProviderEnabled: false },
      { ...search, HomepageLocation: `https://a.example/${'x'.repeat(3000)}` },
      { DefaultSearchProviderEnabled: true, DefaultSearchProviderName: 'X' },
      [],
      null,
      'text',
    ])
      expect(checkPolicy(bad)).toBeInstanceOf(Error);
  });

  it('writes the file whole, and says whether it changed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'box-policy-'));
    try {
      const text = checkPolicy(search) as string;
      expect(writePolicy(dir, text)).toBe('changed');
      expect(readFileSync(join(dir, 'user.json'), 'utf8')).toBe(text);
      expect(writePolicy(dir, text)).toBe('unchanged');
      expect(writePolicy(dir, checkPolicy({ HomepageIsNewTabPage: true }) as string)).toBe('changed');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
