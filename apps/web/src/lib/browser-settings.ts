import type { BrowserSettings, SearchEngine } from '@mose/protocol';
import { t } from '@/lib/i18n.ts';

/** Settings → Browser: the box browser's search engine and home page (the host checks them again). */
export type BrowserSettingsState = BrowserSettings;
export type { SearchEngine };
/** What settings.set takes: homePage null goes back to the new tab page. */
export interface BrowserSettingsPatch {
  search?: SearchEngine;
  searchUrl?: string;
  homePage?: string | null;
}

export const searchEngines = (): { value: SearchEngine; label: string }[] => [
  { value: 'duckduckgo', label: 'DuckDuckGo' },
  { value: 'google', label: 'Google' },
  { value: 'bing', label: 'Bing' },
  { value: 'custom', label: t('Custom…') },
];

/** Why this is not a usable address, or undefined; a search address needs %s where the words go. */
export function addressProblem(text: string, search: boolean): string | undefined {
  const value = text.trim();
  if (!value) return t('Enter a web address.');
  if (search && !value.includes('%s')) return t('Put %s where the search words go.');
  let url: URL;
  try {
    url = new URL(search ? value.replaceAll('%s', 'mose') : value);
  } catch {
    return t('That is not a web address. It starts with https://.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    return t('The address must start with http:// or https://.');
  return undefined;
}
