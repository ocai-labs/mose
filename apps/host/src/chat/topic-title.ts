// A topic's title: its first message until its first turn ends, then a short title from a hidden structured call
// (model/object.ts). The user may rename it at any time; a rename always wins over a generated title.
import { type ChatItem, MAX_TITLE } from '@mose/protocol';
import { withoutBreaks } from '@mose/protocol/reply-breaks';
import { z } from 'zod';
import type { ObjectCaller } from '../model/object.ts';

/** One line, trimmed, at most MAX_TITLE. */
export function cleanTitle(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > MAX_TITLE ? `${line.slice(0, MAX_TITLE - 1).trimEnd()}…` : line;
}

const TitleSchema = z.object({ title: z.string().min(1).max(200) });

const SYSTEM =
  'You name conversations for a list in a chat app. A title is a few words (at most 8) that say what the ' +
  'conversation is about, in the language the user wrote in, with no quotes and no full stop at the end.';

/** The title for a topic from its first exchange; undefined when the call failed (the topic keeps its title). */
export async function generateTitle(
  caller: ObjectCaller,
  items: readonly ChatItem[],
  signal?: AbortSignal,
): Promise<string | undefined> {
  const first = items.find(item => item.kind === 'user');
  if (first?.kind !== 'user') return undefined;
  const answer = items.findLast(item => item.kind === 'agent' && item.phase === 'final_answer');
  const prompt = [
    `The user's first message:\n${first.text.slice(0, 2000)}`,
    ...(answer?.kind === 'agent' ? [`The assistant's answer:\n${withoutBreaks(answer.text).slice(0, 2000)}`] : []),
    'Give the title for this conversation.',
  ].join('\n\n');
  const result = await caller.object({
    role: 'background',
    system: SYSTEM,
    prompt,
    schema: TitleSchema,
    ...(signal ? { signal } : {}),
  });
  if ('failed' in result) return undefined;
  const title = cleanTitle(result.value.title.replace(/^["'“”‘’「」]+|["'“”‘’「」.。]+$/g, ''));
  return title || undefined;
}
