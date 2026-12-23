/**
 * Web UI text. English is the source language: the English message is the key and the fallback. Other languages are
 * catalogs in src/locales/, registered here; the browser's language picks one when this module loads, before any
 * module builds a label.
 */
import { zh } from '@/locales/zh/index.ts';

export const DEFAULT_LOCALE = 'en';
export type TranslationValues = Record<string, string | number>;
export type Catalog = Record<string, string>;

const catalogs: Record<string, Catalog> = { zh };
let locale: string = DEFAULT_LOCALE;

export function getLocale(): string {
  return locale;
}

/** Select a registered locale; unsupported locales fall back to English. Labels built when modules load keep the old one. */
export function setLocale(next: string): void {
  locale = next === DEFAULT_LOCALE || catalogs[next] ? next : DEFAULT_LOCALE;
  if (typeof document !== 'undefined') document.documentElement.lang = locale;
}

/** The catalog for a browser language tag: zh-CN, zh-TW and zh all read Chinese; anything else English. */
export function localeFor(language: string | undefined): string {
  const base = language?.toLowerCase().split('-')[0] ?? '';
  return catalogs[base] ? base : DEFAULT_LOCALE;
}

/** Register a catalog before rendering the application. */
export function registerCatalog(language: string, catalog: Catalog): void {
  catalogs[language] = catalog;
}

/** Translate a UI message and interpolate named values without interpreting markup. */
export function t(message: string, values: TranslationValues = {}): string {
  const translated = catalogs[locale]?.[message] ?? message;
  return translated.replace(/\{([\w]+)\}/g, (placeholder, name: string) =>
    Object.hasOwn(values, name) ? String(values[name]) : placeholder,
  );
}

/** Dates and numbers in the page's language. */
export const intlLocale = () => (locale === 'zh' ? 'zh-CN' : 'en-US');

// Only in the page: tests (Node) stay in English whatever the machine's language.
if (typeof document !== 'undefined') setLocale(localeFor(navigator.language));
