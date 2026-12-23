// Replies: the quote a user message carries above its words (reply-quote.ts), the message a click on the quote jumps
// to, and the conversation as it draws a reply.
import type { ChatItem } from '@mose/protocol';
import { describe, expect, it } from 'vitest';
import { parseReply, quoteText, replySource, saidText } from '@/lib/chat/reply-quote.ts';
import { agent, renderMessages, turnOf, user } from './helpers.tsx';

describe('a reply', () => {
  it('goes out above the words', () => {
    expect(quoteText('First line\nSecond line', '')).toBe('> First line\n> Second line\n\n');
    expect(quoteText('OK', 'One question')).toBe('> OK\n\nOne question');
  });

  it('reads back as a quote and the words', () => {
    expect(parseReply('> OK\n\nOne question')).toEqual({ quote: 'OK', words: 'One question' });
    expect(parseReply('> **Lunch** $32.99\n>\n> Dinner $42.99\n\nToo much?\nAsk them')).toEqual({
      quote: '**Lunch** $32.99\n\nDinner $42.99',
      words: 'Too much?\nAsk them',
    });
    expect(parseReply('>a\r\n>b\r\n\r\nc')).toEqual({ quote: 'a\nb', words: 'c' });
    expect(parseReply('> only the quote')).toEqual({ quote: 'only the quote', words: '' });
    expect(parseReply('> only the quote\n\n')).toEqual({ quote: 'only the quote', words: '' });
    expect(parseReply(quoteText('line one\n\nline two', 'and mine'))).toEqual({
      quote: 'line one\n\nline two',
      words: 'and mine',
    });
  });

  it('leaves other messages as they are', () => {
    expect(parseReply('No quote here')).toBeUndefined();
    expect(parseReply('Words first\n> then a quote\n\nmore')).toBeUndefined();
    expect(parseReply('> a quote\nstraight into words')).toBeUndefined();
    expect(parseReply('>\n\nwords')).toBeUndefined();
    expect(parseReply('')).toBeUndefined();
  });

  it('titles a browser card by what the user said', () => {
    expect(saidText('> Lunch is $32.99\n\nToo much')).toBe('Too much');
    expect(saidText('> Lunch is $32.99')).toBe('Lunch is $32.99');
    expect(saidText('Find me flights')).toBe('Find me flights');
  });
});

const items: ChatItem[] = [
  agent('a1', 'Lunch is $32.99'),
  user('u1', 'Thanks'),
  agent('a2', 'Lunch is $32.99\n\nDinner is $42.99'),
  { id: 'n1', kind: 'notice', text: 'Lunch is $32.99' },
  user('u2', '> Lunch is $32.99\n\nToo much'),
  agent('a3', 'Lunch is $32.99'),
];

describe("a reply's quote jumps to", () => {
  it('the newest exact match before the reply', () => {
    expect(replySource('Lunch is $32.99', items, 'u2')?.id).toBe('a1');
    expect(replySource('Lunch is $32.99', [...items, user('u3', '> Lunch is $32.99\n\nok')], 'u3')?.id).toBe('a3');
  });

  it('else the newest that begins with it', () => {
    expect(replySource('Lunch is $32.99\n\nDinner', items, 'u2')?.id).toBe('a2');
  });

  it("the user's own reply, read as its words", () => {
    expect(replySource('Too much', [...items, user('u3', '> Too much\n\nyes')], 'u3')?.id).toBe('u2');
    expect(replySource('Thanks', items, 'u2')?.id).toBe('u1');
  });

  it('nothing when it is not loaded', () => {
    expect(replySource('Breakfast', items, 'u2')).toBeUndefined();
    expect(replySource('Too much', items, 'u2')).toBeUndefined();
  });
});

const render = (shown: ChatItem[]) => renderMessages(turnOf('idle'), shown);

describe('the conversation', () => {
  it('shows a reply as whom it answered, the quote, then the words', () => {
    const html = render([agent('a1', 'Lunch is **$32.99**'), user('u1', '> Lunch is **$32.99**\n\nToo much')]);
    expect(html).toContain('You replied to Jason');
    expect(html).toContain('data-streamdown="strong"');
    expect(html).toContain('Too much');
    expect(html).not.toContain('&gt; Lunch');
    expect(html).toContain('role="button"');
  });

  it("says when the quote is the user's own, and does nothing when the message is not loaded", () => {
    expect(render([user('u1', 'Thanks'), user('u2', '> Thanks\n\nyou too')])).toContain('You replied to yourself');
    const gone = render([user('u2', '> An older message\n\nyes')]);
    expect(gone).toContain('You replied to Jason');
    expect(gone).not.toContain('role="button"');
  });

  it('shows other messages as they are', () => {
    const html = render([user('u1', '> a quote\nstraight into words')]);
    expect(html).not.toContain('You replied to');
    expect(html).toContain('&gt; a quote');
  });
});
