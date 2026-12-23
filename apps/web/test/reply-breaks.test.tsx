// A reply shown as the messages the model broke it into (packages/protocol reply-breaks.ts): one bubble per message,
// each with its own actions; no break, one bubble however many paragraphs; a quote of a later bubble jumps back.
import { MESSAGE_BREAK } from '@mose/protocol/reply-breaks';
import { describe, expect, it } from 'vitest';
import { replyParts } from '@/components/chat-view/agent-message.tsx';
import { replySource } from '@/lib/chat/reply-quote.ts';
import { agent, renderMessages, turnOf, user } from './helpers.tsx';

const B = `\n${MESSAGE_BREAK}\n`;
const bubbles = (html: string) => html.match(/data-variant="secondary"/g)?.length ?? 0;
const actions = (html: string) => html.match(/data-slot="message-actions"/g)?.length ?? 0;
const asked = user('u', 'Will it rain?');

describe('the conversation shows a reply as the messages the model broke it into', () => {
  it('one bubble per message, each with its own actions, in order', () => {
    const html = renderMessages(turnOf('idle'), [
      asked,
      agent('a', `Yes, after 3pm.${B}About 8mm, heaviest at 5.${B}Want a reminder?`, { at: '2026-12-08T10:00:00Z' }),
    ]);
    expect(bubbles(html)).toBe(3);
    expect(actions(html)).toBe(4); // the user's message and the three bubbles
    expect(html).not.toContain('message_break');
    expect(html.indexOf('Yes, after 3pm.')).toBeLessThan(html.indexOf('About 8mm'));
    expect(html.indexOf('About 8mm')).toBeLessThan(html.indexOf('Want a reminder?'));
  });

  it('without a break, one bubble however many paragraphs and lists', () => {
    const html = renderMessages(turnOf('idle'), [asked, agent('a', 'Two options:\n\n- A\n- B\n\nI would take A.')]);
    expect(bubbles(html)).toBe(1);
  });

  it('while it arrives, an unfinished break never shows and a reply that is only one keeps the dots', () => {
    expect(replyParts('Yes.\n<message_br', true)).toEqual({ bubbles: ['Yes.'], dots: false, links: [] });
    expect(replyParts('<message_br', true)).toEqual({ bubbles: [], dots: true, links: [] });
    expect(replyParts(`Yes.${B}https://a.co/x`, false)).toEqual({
      bubbles: ['Yes.'],
      dots: false,
      links: ['https://a.co/x'],
    });
  });

  it('a quote of a later bubble jumps to its reply', () => {
    const items = [asked, agent('a', `First.${B}Second.`), user('u2', '> Second.\n\nwhy?')];
    expect(replySource('Second.', items, 'u2')?.id).toBe('a');
  });
});
