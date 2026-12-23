// What a new context window starts with, after the frozen system prompt:
// - one handoff message: the summary of the old window, then today's and yesterday's journal, newest entries first,
//   about 3000 tokens in all (the oldest journal lines are cut first);
// - the last 10 completed user and agent messages as plain text, within 3000 tokens (newest kept first), with the
//   paths of the images and files the user attached, so the agent can look at them again.
// The messages are AI SDK messages the host stores.
import { type ChatItem, MAX_WINDOW_SUMMARY } from '@mose/protocol';
import type { AssistantModelMessage, UserModelMessage } from 'ai';
import { estimateTokens, truncateToTokens } from '../shared/tokens.ts';
import { attachmentLines } from '../work/uploads.ts';

export const HANDOFF_TOKENS = 3000;
export const TAIL_TOKENS = 3000;
export const TAIL_MESSAGES = 10;
const TRUNCATED = '\n(truncated)';

/**
 * The divider's summary when the window has none: the flush failed, timed out or had nothing new to journal. True in
 * each case: the handoff still carries the journal and the latest messages.
 */
export const FALLBACK_SUMMARY = 'No new summary this time: the journal and the latest messages were carried over.';

export const HANDOFF_INTRO =
  '<context>This conversation continues from an earlier context window. Below: a summary of what came before, then ' +
  'the journal for today and yesterday (newest first). The latest messages follow again as plain text. Continue ' +
  'naturally and do not mention the window.</context>';

export type TailItem = Extract<ChatItem, { kind: 'user' | 'agent' }>;

/** An entry with nothing left but its heading. */
const headingOnly = (entry: string) => /^## [^\n]*$/.test(entry);

/**
 * A day's journal with its entries (level-two headings) newest first. The summary shown above it was journaled too:
 * its paragraphs are left out, and an entry left with only its heading goes.
 */
export function journalNewestFirst(text: string, summary?: string): string {
  let body = text;
  for (const paragraph of summary?.split(/\n\s*\n/) ?? []) {
    const shown = paragraph.trim();
    if (shown.length >= 20) body = body.split(shown).join('');
  }
  return body
    .split(/(?=^## )/m)
    .map(entry => entry.trim())
    .filter(entry => entry && !headingOnly(entry))
    .reverse()
    .join('\n\n');
}

/** The handoff message: summary first, then the journal days (today first), cut to HANDOFF_TOKENS. */
export function handoffMessage(
  summary: string | undefined,
  journals: { date: string; text: string }[],
): { message: UserModelMessage; truncated: boolean } {
  const parts: string[] = [];
  if (summary?.trim()) parts.push(`## Summary of the earlier conversation\n\n${summary.trim()}`);
  for (const { date, text } of journals) {
    const entries = journalNewestFirst(text, summary);
    if (entries) parts.push(`## Journal ${date}\n\n${entries}`);
  }
  const bounded = truncateToTokens(parts.join('\n\n'), HANDOFF_TOKENS);
  const body = `${bounded.text}${bounded.truncated ? TRUNCATED : ''}`;
  return {
    message: { role: 'user', content: [{ type: 'text', text: body ? `${HANDOFF_INTRO}\n\n${body}` : HANDOFF_INTRO }] },
    truncated: bounded.truncated,
  };
}

/** A user message's images: where they were saved, or how many there were when they were not. */
function imageLines(item: TailItem): string {
  if (item.kind !== 'user' || !item.images?.length) return '';
  const paths = item.images.flatMap(image => (image.path ? [image.path] : []));
  const unsaved = item.images.length - paths.length;
  return [
    ...paths.map(path => `[Attached image, saved at ${path}]`),
    ...(unsaved ? [`[${unsaved} attached ${unsaved === 1 ? 'image' : 'images'}, not saved]`] : []),
  ].join('\n');
}

/** Completed user and agent messages, newest TAIL_MESSAGES of them, oldest first. */
export function completedMessages(items: readonly ChatItem[], exclude: ReadonlySet<string>): TailItem[] {
  return items
    .filter(
      (item): item is TailItem =>
        (item.kind === 'user' && !exclude.has(item.id)) || (item.kind === 'agent' && item.done && !!item.text.trim()),
    )
    .slice(-TAIL_MESSAGES);
}

/** The tail as model messages, oldest first, newest kept first within TAIL_TOKENS. */
export function tailMessages(items: readonly TailItem[]): {
  messages: (UserModelMessage | AssistantModelMessage)[];
  truncated: boolean;
} {
  let remaining = TAIL_TOKENS;
  let truncated = false;
  const selected: (UserModelMessage | AssistantModelMessage)[] = [];
  for (const item of [...items].reverse()) {
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    const lines = [imageLines(item), item.kind === 'user' && item.files ? attachmentLines(item.files) : '']
      .filter(Boolean)
      .join('\n');
    const text = lines ? `${item.text}\n${lines}`.trim() : item.text;
    const bounded = truncateToTokens(text, remaining);
    truncated ||= bounded.truncated;
    remaining -= estimateTokens(bounded.text);
    const content = `${bounded.text}${bounded.truncated ? TRUNCATED : ''}`;
    selected.unshift(
      item.kind === 'user'
        ? { role: 'user', content: [{ type: 'text', text: content }] }
        : { role: 'assistant', content: [{ type: 'text', text: content }] },
    );
  }
  return { messages: selected, truncated };
}

/** The summary the divider shows, at most MAX_WINDOW_SUMMARY characters. */
export function windowSummary(summary: string): string {
  const clean = summary.trim();
  return clean.length <= MAX_WINDOW_SUMMARY ? clean : `${clean.slice(0, MAX_WINDOW_SUMMARY - 1).trimEnd()}…`;
}
