// A reply's links as their own link cards: the shared split (packages/protocol/fixtures/links), the bubble and the dots,
// the conversation's rows, and the session's preview requests.
import { readFileSync } from 'node:fs';
import { splitReplyLinks } from '@mose/protocol/reply-links';
import { describe, expect, it } from 'vitest';
import { replyParts } from '@/components/chat-view/agent-message.tsx';
import { Session } from '@/lib/connection/session.ts';
import { agent, fakeTransport, renderMessages, settle, turnOf, user } from './helpers.tsx';

interface LinksCase {
  about: string;
  text: string;
  final: boolean;
  expect: { text: string; links: string[] };
}
const cases = JSON.parse(
  readFileSync(new URL('../../../packages/protocol/fixtures/links/cases.json', import.meta.url), 'utf8'),
) as LinksCase[];

describe('the page splits replies as the shared cases say', () => {
  it.each(cases)('$about', ({ text, final, expect: wanted }) => {
    expect(splitReplyLinks(text, final)).toEqual(wanted);
  });
});

describe('the bubble and the dots', () => {
  it('the dots stay while what shows of a reply is only part of a link, and give way to its words', () => {
    expect(replyParts('', true)).toEqual({ bubbles: [], dots: true, links: [] });
    expect(replyParts('https://gith', true)).toEqual({ bubbles: [], dots: true, links: [] });
    expect(replyParts('h', true)).toEqual({ bubbles: [], dots: true, links: [] });
    expect(replyParts('Here:\nhttps://a.co', true)).toMatchObject({ bubbles: ['Here:'], dots: false, links: [] });
    expect(replyParts('Hello', true)).toEqual({ bubbles: ['Hello'], dots: false, links: [] });
  });

  it('a finished reply that was only a link has no bubble and no dots, and gives its link', () => {
    expect(replyParts('https://github.com/', false)).toEqual({
      bubbles: [],
      dots: false,
      links: ['https://github.com/'],
    });
    expect(replyParts('Done.\n\nhttps://github.com/', false)).toEqual({
      bubbles: ['Done.'],
      dots: false,
      links: ['https://github.com/'],
    });
  });
});

const cards = (html: string) => html.match(/data-slot="link-message"/g)?.length ?? 0;
const dots = (html: string) => html.match(/data-slot="typing-dots"/g)?.length ?? 0;

describe('the conversation shows a reply and then its links', () => {
  const asked = user('u', 'Where can I book?');
  const answering = turnOf('answering', { turnId: 't1' });
  const idle = turnOf('idle');

  it('the bubble without the link lines, then one card per link', () => {
    const html = renderMessages(idle, [
      asked,
      agent(
        'a',
        'Book on the [official site](https://www.louvre.fr/en) or at the door.\n\nhttps://www.louvre.fr/en/visit\nhttps://github.com/',
        { phase: 'final_answer', at: '2026-12-05T10:00:00Z' },
      ),
    ]);
    expect(cards(html)).toBe(2);
    // The bubble keeps its sentence and its named link; the link lines left it.
    expect(html).toContain('>official site</a>');
    expect(html).not.toContain('>https://github.com/<');
    expect(html.indexOf('or at the door')).toBeLessThan(html.indexOf('data-slot="link-message"'));
    expect(html.indexOf('href="https://www.louvre.fr/en/visit"')).toBeLessThan(
      html.indexOf('href="https://github.com/"'),
    );
    // Until the preview comes, a card is titled by its host and opens the page in a new tab.
    expect(html).toContain('aria-label="louvre.fr, louvre.fr"');
    expect(html).toMatch(/<a href="https:\/\/github.com\/" target="_blank" rel="noopener noreferrer"/);
    expect(html.match(/data-slot="message-actions"/g)).toHaveLength(4);
  });

  it('a reply that is only a link: the card alone, no bubble', () => {
    const html = renderMessages(idle, [asked, agent('a', 'https://github.com/')]);
    expect(cards(html)).toBe(1);
    expect(html.match(/data-variant="secondary"/g)).toBeNull();
    expect(dots(html)).toBe(0);
  });

  it('no card while the reply streams; a reply that so far is only a link is the dots', () => {
    const streaming = renderMessages(answering, [
      asked,
      agent('a', 'Here:\n\nhttps://a.com\nMore', { done: false, phase: 'final_answer' }),
    ]);
    expect(cards(streaming)).toBe(0);
    const onlyLink = renderMessages(answering, [
      asked,
      agent('a', 'https://github.c', { done: false, phase: 'final_answer' }),
    ]);
    expect(cards(onlyLink)).toBe(0);
    expect(dots(onlyLink)).toBe(1);
  });

  it('the dots come after the cards while the turn goes on', () => {
    const html = renderMessages(turnOf('thinking', { turnId: 't1' }), [
      asked,
      agent('c', 'Looking.\n\nhttps://a.com', { phase: 'commentary' }),
    ]);
    expect(cards(html)).toBe(1);
    expect(dots(html)).toBe(1);
    expect(html.indexOf('data-slot="link-message"')).toBeLessThan(html.indexOf('data-slot="typing-dots"'));
  });
});

describe('link previews from the host', () => {
  async function connected() {
    const { transport, sockets } = fakeTransport();
    const session = new Session(transport);
    session.start();
    await settle();
    sockets[0]!.open();
    return { session, socket: sockets[0]! };
  }
  const asks = (sent: unknown[]) =>
    sent.filter((m): m is { t: string; requestId: string; url: string } => {
      return (m as { t: string }).t === 'link.preview';
    });

  it('asks once per URL however many cards want it, and gives the card', async () => {
    const { session, socket } = await connected();
    const first = session.previewLink('https://a.com');
    const second = session.previewLink('https://a.com');
    const [ask] = asks(socket.sent);
    expect(asks(socket.sent)).toHaveLength(1);
    expect(ask).toMatchObject({ url: 'https://a.com' });
    socket.receive({ t: 'link.result', requestId: ask!.requestId, preview: { url: 'https://a.com/', title: 'A' } });
    expect(await first).toEqual({ url: 'https://a.com/', title: 'A' });
    expect(await second).toEqual({ url: 'https://a.com/', title: 'A' });
  });

  it('asks a busy host once more, and forgets a failure so a later card asks again', async () => {
    const { session, socket } = await connected();
    const preview = session.previewLink('https://b.com');
    socket.receive({
      t: 'link.result',
      requestId: asks(socket.sent)[0]!.requestId,
      error: { code: 'busy', message: 'x' },
    });
    await new Promise(resolve => setTimeout(resolve, 550));
    expect(asks(socket.sent)).toHaveLength(2);
    socket.receive({
      t: 'link.result',
      requestId: asks(socket.sent)[1]!.requestId,
      error: { code: 'unavailable', message: 'No preview' },
    });
    await expect(preview).rejects.toThrow('No preview');
    void session.previewLink('https://b.com').catch(() => {});
    expect(asks(socket.sent)).toHaveLength(3);
  });
});
