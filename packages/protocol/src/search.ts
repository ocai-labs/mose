// Search (⌘K): one query across the conversations, the agent's documents and its memory.
import { z } from 'zod';
import { kindsOf, opt, str, tagged } from './shape.ts';

const requestId = str;

/** conversation: a message in main or a topic; doc: a document; memory: a memory or journal file. */
export const SearchHitKindSchema = z.enum(['conversation', 'doc', 'memory']);
export type SearchHitKind = z.infer<typeof SearchHitKindSchema>;

/**
 * One hit. target: what it opens — the conversation id (MAIN or a topic's), the docId, or the memory file's path.
 * key tells hits apart; title and snippet are plain text; at: ISO, when known. itemId: the message a conversation hit
 * is in.
 */
export const SearchHitSchema = z.object({
  kind: SearchHitKindSchema,
  key: str,
  target: str,
  title: str,
  snippet: str,
  at: opt(str),
  itemId: opt(str),
});
export type SearchHit = z.infer<typeof SearchHitSchema>;

/**
 * A Markdown message or file as one line of plain text, for a hit's snippet: links and pictures keep their words,
 * and emphasis, code, heading, quote and list marks go.
 */
export function plainSnippet(markdown: string): string {
  return markdown
    .replace(/```[^\n]*/gu, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/<[^>\n]+>/gu, ' ')
    .replace(/^\s{0,3}(?:#{1,6}|>+|[-*+]|\d+[.)])\s+/gmu, '')
    .replace(/(\*\*|__|~~|`)(?=\S)([^\n]*?\S)\1/gu, '$2')
    .replace(/(^|[^\p{L}\p{N}*_])[*_](?=\S)([^\n*_]*?\S)[*_](?![\p{L}\p{N}])/gu, '$1$2')
    .replace(/\s+/gu, ' ')
    .trim();
}

export const searchClientMessages = [tagged('search.query', { requestId, query: str })] as const;

export const searchServerMessages = [
  /** Best first; query: the one asked, so a page drops answers to an older one. */
  tagged('search.results', { requestId, query: str, hits: z.array(SearchHitSchema) }),
] as const;

export const SEARCH_KINDS = kindsOf(searchClientMessages);
