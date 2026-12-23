// Every reply-links case is well formed, and splitReplyLinks() gives what it expects.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { MAX_REPLY_LINKS, splitReplyLinks } from '../src/reply-links.ts';

/** One case: a reply's text so far, whether it is final (done streaming), and what the split gives. */
const ReplyLinksCaseSchema = z.strictObject({
  about: z.string(),
  text: z.string(),
  final: z.boolean(),
  expect: z.strictObject({ text: z.string(), links: z.array(z.string()).max(MAX_REPLY_LINKS) }),
});
type ReplyLinksCase = z.infer<typeof ReplyLinksCaseSchema>;

const raw = JSON.parse(readFileSync(new URL('../fixtures/links/cases.json', import.meta.url), 'utf8')) as unknown[];

describe('reply links cases', () => {
  it('exist', () => {
    expect(raw.length).toBeGreaterThan(30);
  });

  describe.each(raw.map((entry, index) => ({ entry, index })))('case $index', ({ entry }) => {
    const parsed = ReplyLinksCaseSchema.safeParse(entry);
    it('matches the case format', () => {
      expect(parsed.error?.issues).toBeUndefined();
    });
    it('is what splitReplyLinks() says', () => {
      const one = parsed.data as ReplyLinksCase;
      expect(splitReplyLinks(one.text, one.final), one.about).toEqual(one.expect);
    });
  });

  it('have distinct descriptions', () => {
    const abouts = raw.map(entry => (entry as ReplyLinksCase).about);
    expect(new Set(abouts).size).toBe(abouts.length);
  });
});

describe('splitReplyLinks', () => {
  it('never shows a link line while it streams in, nor a link before it is whole', () => {
    const reply = 'Here are the two pages.\n\nhttps://a.com/one\nhttps://b.com/two';
    for (let end = 0; end <= reply.length; end++) {
      const { text, links } = splitReplyLinks(reply.slice(0, end), false);
      expect('Here are the two pages.'.startsWith(text.trimEnd())).toBe(true);
      expect(['https://a.com/one', 'https://b.com/two'].slice(0, links.length)).toEqual(links);
    }
    expect(splitReplyLinks(reply, true)).toEqual({
      text: 'Here are the two pages.',
      links: ['https://a.com/one', 'https://b.com/two'],
    });
  });
});
