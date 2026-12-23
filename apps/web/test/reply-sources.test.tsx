// A reply that searched the web: the pages it cites are small pills in its text (the site's name,
// the page's title on hover), where the model's service says it cites them; sources without places follow its text.
// Codex's private citation marks are left out, and Copy copies the words without the pills.
import { describe, expect, it } from 'vitest';
import { replyParts } from '@/components/chat-view/agent-message.tsx';
import { withCitations, withoutCitations } from '@/lib/chat/citations.ts';
import { agent, renderMessages, user } from './helpers.tsx';

const MARK = '\uE200cite\uE202turn0search0\uE201';
const SOURCES = [
  { url: 'https://www.nodejs.org/en/about', title: 'Node.js releases' },
  { url: 'https://endoflife.date/nodejs' },
];

describe('a reply with sources', () => {
  it('shows a pill where the reply cites a page, after the cited words', () => {
    const text = `Node 26 is LTS ${MARK}. It ends in 2029.`;
    const html = renderMessages(undefined, [
      user('u1', 'latest node?'),
      agent('a1', text, {
        phase: 'final_answer',
        sources: SOURCES,
        cites: [
          { at: `Node 26 is LTS ${MARK}`.length, source: 0 },
          { at: text.length, source: 1 },
        ],
      }),
    ]);
    expect(html).toMatch(/Node 26 is LTS<a [^>]*href="https:\/\/www\.nodejs\.org\/en\/about"[^>]*>/);
    expect(html).toContain('title="Node.js releases"');
    expect(html).toContain('>nodejs.org</span>');
    expect(html).toContain('title="endoflife.date"');
    expect(html).not.toContain('turn0search0');
  });

  it('puts sources without places after the text, and only once the reply is done', () => {
    expect(withCitations('Node 26 is LTS.', SOURCES, undefined)).toBe(
      'Node 26 is LTS.\n\n[1](#citation-0) [2](#citation-1)',
    );
    expect(withCitations('Node 26 is LTS.', SOURCES, undefined, false)).toBe('Node 26 is LTS.');
    expect(withCitations('Node 26 is LTS.', undefined, undefined)).toBe('Node 26 is LTS.');
    const html = renderMessages(undefined, [
      agent('a1', 'Node 26 is LTS.', { phase: 'final_answer', sources: SOURCES }),
    ]);
    expect(html).toContain('>endoflife.date</span>');
  });

  it('skips a place past the text or a source it does not have, and keeps the order of places', () => {
    expect(
      withCitations('ab', SOURCES, [
        { at: 2, source: 1 },
        { at: 1, source: 0 },
        { at: 9, source: 0 },
        { at: 1, source: 5 },
      ]),
    ).toBe('a[1](#citation-0)b[2](#citation-1)');
  });

  it('copies the words without the pills', () => {
    expect(withoutCitations('a[1](#citation-0)b\n\n[2](#citation-1)')).toBe('ab');
    expect(withoutCitations('plain [link](https://a.co)')).toBe('plain [link](https://a.co)');
  });

  it('leaves citation marks out of the bubbles, also one still arriving', () => {
    expect(replyParts(`Node 26 is LTS ${MARK}.`, false).bubbles).toEqual(['Node 26 is LTS.']);
    expect(replyParts('Node 26 is LTS \uE200cite\uE202tu', true).bubbles).toEqual(['Node 26 is LTS']);
  });
});
