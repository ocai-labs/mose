// Every composer-link case is well formed, and composerLinkUrl() gives what it expects; sentLinks() keeps only what a
// message may carry.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { composerLinkUrl, MAX_SENT_LINKS, sentLinks } from '../src/user-links.ts';

/** One case: the composer's text, and the URL whose card it shows (null: none). */
const ComposerLinkCaseSchema = z.strictObject({ about: z.string(), text: z.string(), expect: z.string().nullable() });
type ComposerLinkCase = z.infer<typeof ComposerLinkCaseSchema>;

const raw = JSON.parse(readFileSync(new URL('../fixtures/links/composer.json', import.meta.url), 'utf8')) as unknown[];

describe('composer link cases', () => {
  it('exist', () => {
    expect(raw.length).toBeGreaterThan(20);
  });

  describe.each(raw.map((entry, index) => ({ entry, index })))('case $index', ({ entry }) => {
    const parsed = ComposerLinkCaseSchema.safeParse(entry);
    it('matches the case format', () => {
      expect(parsed.error?.issues).toBeUndefined();
    });
    it('is what composerLinkUrl() says', () => {
      const one = parsed.data as ComposerLinkCase;
      expect(composerLinkUrl(one.text) ?? null, one.about).toBe(one.expect);
    });
  });

  it('have distinct descriptions', () => {
    const abouts = raw.map(entry => (entry as ComposerLinkCase).about);
    expect(new Set(abouts).size).toBe(abouts.length);
  });
});

describe('sentLinks', () => {
  it('keeps http(s) URLs in the text, once each, in order', () => {
    const text = 'https://a.com/one and https://b.com/two';
    expect(sentLinks(text, ['https://b.com/two', 'https://a.com/one', 'https://b.com/two'])).toEqual([
      'https://b.com/two',
      'https://a.com/one',
    ]);
  });

  it('drops links not in the text, other schemes, and nothing sent', () => {
    expect(sentLinks('https://a.com', ['https://elsewhere.com', 'javascript:alert(1)', 'ftp://a.com'])).toEqual([]);
    expect(sentLinks('https://a.com', undefined)).toEqual([]);
  });

  it(`keeps at most ${MAX_SENT_LINKS}`, () => {
    const urls = Array.from({ length: MAX_SENT_LINKS + 2 }, (_, index) => `https://a.com/${index}`);
    expect(sentLinks(urls.join(' '), urls)).toEqual(urls.slice(0, MAX_SENT_LINKS));
  });
});
