// A link the user writes: the composer shows the card of the draft's first URL once it has settled, × hides it for that
// URL, the send names the URL whose card was kept, and the sent message shows that card after its bubble.
import { type ChatItem, MAIN } from '@mose/protocol';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ComposerLinkCard, cardFor, sentCardLinks } from '@/components/chat-view/composer-link.tsx';
import { NEW_TOPIC } from '@/lib/connection/conversations.ts';
import { Session } from '@/lib/connection/session.ts';
import { agent, type FakeSocket, fakeTransport, renderMessages, settle, turnOf, user } from './helpers.tsx';

const URL_A = 'https://shop.example/filter';

async function openSession() {
  const { transport, sockets } = fakeTransport({ retryMs: 5 });
  const session = new Session(transport);
  session.start();
  await settle();
  const socket = sockets[0]!;
  socket.open();
  socket.receive({ t: 'chat.reset', items: [], more: false, turn: turnOf('idle') });
  return { session, socket };
}
const last = (socket: FakeSocket) => socket.sent.at(-1) as Record<string, unknown>;

describe('the composer’s link card', () => {
  it('shows once the draft has held the URL, unless it was hidden', () => {
    expect(cardFor(URL_A, undefined, new Set())).toBeUndefined();
    expect(cardFor(URL_A, 'https://shop.example/fil', new Set())).toBeUndefined();
    expect(cardFor(URL_A, URL_A, new Set())).toBe(URL_A);
    expect(cardFor(URL_A, URL_A, new Set([URL_A]))).toBeUndefined();
    expect(cardFor(undefined, URL_A, new Set())).toBeUndefined();
  });

  it('is sent only while the draft’s first URL is still the card’s', () => {
    expect(sentCardLinks(URL_A, `Is this good? ${URL_A}`)).toEqual([URL_A]);
    expect(sentCardLinks(URL_A, 'Is this good?')).toEqual([]);
    expect(sentCardLinks(URL_A, `https://other.example/ then ${URL_A}`)).toEqual([]);
    expect(sentCardLinks(undefined, URL_A)).toEqual([]);
  });

  it('shows the host until the preview comes, and a × that hides it', () => {
    const html = renderToStaticMarkup(<ComposerLinkCard url={URL_A} first onDismiss={() => {}} />);
    expect(html).toContain('data-slot="composer-link"');
    expect(html).toContain('shop.example');
    expect(html).toContain('aria-label="Remove link preview"');
    expect(html).not.toContain('<img');
  });
});

describe('a message’s links', () => {
  it('go with chat.send, and not with a new topic’s first message', async () => {
    const { session, socket } = await openSession();
    expect(session.send(MAIN, `Is this good? ${URL_A}`, [], false, [], [URL_A])).toBe(true);
    expect(last(socket)).toMatchObject({ t: 'chat.send', links: [URL_A] });
    session.send(MAIN, 'no links');
    expect(last(socket)).not.toHaveProperty('links');
    session.send(NEW_TOPIC, `Plan around ${URL_A}`, [], false, [], [URL_A]);
    expect(last(socket)).toMatchObject({ t: 'topic.create' });
    expect(last(socket)).not.toHaveProperty('links');
  });

  it('show as cards after the user’s bubble, on their side', () => {
    const sent: ChatItem = { ...user('u1', `Is this good? ${URL_A}`), links: [URL_A] } as ChatItem;
    const html = renderMessages(undefined, [sent, agent('a1', 'It is.')]);
    expect(html).toContain('data-slot="link-message"');
    expect(html).toContain('data-side="user"');
    expect(html).toContain(`href="${URL_A}"`);
    expect(renderMessages(undefined, [user('u1', `Is this good? ${URL_A}`)])).not.toContain('data-slot="link-message"');
  });
});
