import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getLocale, localeFor, registerCatalog, setLocale, t } from '@/lib/i18n.ts';
import { zh, zhParts } from '@/locales/zh/index.ts';

afterEach(() => setLocale('en'));

describe('web translations', () => {
  it('defaults to English and interpolates values', () => {
    expect(getLocale()).toBe('en');
    expect(t('Hello, {name}!', { name: 'Ada' })).toBe('Hello, Ada!');
    expect(t('Missing {value}')).toBe('Missing {value}');
  });

  it('uses registered translations and falls back for missing messages and locales', () => {
    registerCatalog('test', { 'Hello, {name}!': 'Welcome, {name}!' });
    setLocale('test');
    expect(t('Hello, {name}!', { name: 'Ada' })).toBe('Welcome, Ada!');
    expect(t('Not in the catalog')).toBe('Not in the catalog');
    setLocale('unsupported');
    expect(getLocale()).toBe('en');
  });

  it('picks Chinese for any zh browser language, English for the rest', () => {
    expect(localeFor('zh-CN')).toBe('zh');
    expect(localeFor('zh-TW')).toBe('zh');
    expect(localeFor('en-US')).toBe('en');
    expect(localeFor('fr')).toBe('en');
    expect(localeFor(undefined)).toBe('en');
    setLocale('zh');
    expect(t('{count} messages', { count: 3 })).toBe('3 条消息');
  });
});

/** Every literal message passed to t() in src (also one the formatter moved to the next line). */
function messagesInSource(): Set<string> {
  const root = join(import.meta.dirname, '..', 'src');
  const found = new Set<string>();
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.tsx?$/.test(entry.name)) continue;
    const text = readFileSync(join(entry.parentPath, entry.name), 'utf8');
    // A long message is on the line after t( (the formatter breaks it there).
    for (const match of text.matchAll(/\bt\(\s*(['"])((?:\\.|(?!\1).)*)\1/g))
      found.add(match[2]!.replace(/\\(.)/g, '$1'));
  }
  return found;
}

describe('the Chinese catalog', () => {
  const messages = messagesInSource();

  it('translates every message the page shows', () => {
    expect(messages.size).toBeGreaterThan(100);
    expect([...messages].filter(message => !Object.hasOwn(zh, message))).toEqual([]);
  });

  it('keeps each message in one file', () => {
    const seen = new Map<string, string>();
    const twice: string[] = [];
    for (const [part, catalog] of Object.entries(zhParts))
      for (const key of Object.keys(catalog)) {
        if (seen.has(key)) twice.push(`${key} (${seen.get(key)}, ${part})`);
        seen.set(key, part);
      }
    expect(twice).toEqual([]);
  });

  it('holds nothing the page no longer shows, and keeps the placeholders', () => {
    expect(Object.keys(zh).filter(key => !messages.has(key))).toEqual([]);
    const names = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort();
    for (const [key, value] of Object.entries(zh)) expect(names(value), key).toEqual(names(key));
  });
});
