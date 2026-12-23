/**
 * A reply to a message, as the iOS app's ReplyQuote: the quoted message goes out as Markdown above the user's words,
 * "> " before each of its lines, a blank line, then the words. The agent reads it so and the history keeps it so; the
 * conversation shows such a message as a quote over the user's bubble.
 */
import type { ChatItem } from '@mose/protocol';

/** A user message that replies to another: the quoted text, and the user's own words after it (empty: only the quote). */
export type ReplyQuote = { quote: string; words: string };

/** The message a reply goes out as: each line of the quote after "> ", a blank line, then the words. */
export const quoteText = (quote: string, words: string) =>
  `${quote
    .split('\n')
    .map(line => `> ${line}`)
    .join('\n')}\n\n${words}`;

/**
 * A message that begins with one or more quote lines (">" or "> " before each), then a blank line or its end;
 * undefined for any other, which shows as it is.
 */
export function parseReply(text: string): ReplyQuote | undefined {
  if (!text.startsWith('>')) return undefined;
  const lines = text.split(/\r?\n/);
  const quoted: string[] = [];
  let index = 0;
  for (; index < lines.length && lines[index]!.startsWith('>'); index++) {
    const rest = lines[index]!.slice(1);
    quoted.push(rest.startsWith(' ') ? rest.slice(1) : rest);
  }
  if (index < lines.length && lines[index]!.trim() !== '') return undefined;
  const quote = quoted.join('\n').trim();
  if (!quote) return undefined;
  return { quote, words: lines.slice(index).join('\n').trim() };
}

/** What a user message says, a reply's words without its quote (the quote, when it has no words): a browser card's title. */
export function saidText(text: string): string {
  const reply = parseReply(text);
  if (!reply) return text;
  return reply.words || reply.quote;
}

/**
 * The message a quote came from, to jump to: among `items` (oldest first) before `reply`, the newest user message or
 * agent reply whose text is the quote, else the newest whose text begins with it, else the newest agent reply that holds
 * it (a quote of one of its bubbles past the first, lib/chat/reply-bubbles.ts). A reply of the user's is read as its
 * words. Undefined when none is loaded.
 */
export function replySource(quote: string, items: readonly ChatItem[], reply: string): ChatItem | undefined {
  const end = items.findLastIndex(item => item.id === reply);
  const earlier: { item: ChatItem; text: string }[] = [];
  for (let index = (end < 0 ? items.length : end) - 1; index >= 0; index--) {
    const item = items[index]!;
    if (item.kind === 'agent') earlier.push({ item, text: item.text.trim() });
    else if (item.kind === 'user') earlier.push({ item, text: (parseReply(item.text)?.words ?? item.text).trim() });
  }
  return (
    earlier.find(entry => entry.text === quote) ??
    earlier.find(entry => entry.text.startsWith(quote)) ??
    earlier.find(entry => entry.item.kind === 'agent' && entry.text.includes(quote))
  )?.item;
}
