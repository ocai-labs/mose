// The page's search (⌘K) over memory's index: memory files, the journal, the chat's messages and the documents in
// /work/documents, as SearchHits. A message opens its conversation (main or a topic: the transcript knows which); a
// message whose conversation is gone (a deleted topic) is left out. A document opens in the document view, by its path;
// a memory or journal hit opens that file in System Files.
import { MAIN, plainSnippet, type SearchHit, type SearchHitKind } from '@mose/protocol';
import { DOCS_DIR } from '../work/paths.ts';
import type { MemorySearch, SearchResult } from './search.ts';

export const MAX_QUERY_CHARS = 200;
/** At most this many hits of one kind. */
export const HITS_PER_KIND = 8;
const SNIPPET_CHARS = 200;
const KIND_ORDER: readonly SearchHitKind[] = ['conversation', 'doc', 'memory'];

/** A refusal the user should read. */
export class SearchRefusal extends Error {}

export interface SearchContext {
  /** The conversation a chat message is in (MAIN or a topic id); undefined when it is gone. */
  conversationOf(itemId: string): string | undefined;
  /** A topic's title. */
  titleOf(conversation: string): string | undefined;
}

/** The SearchContext of the transcript store. */
export const storeContext = (store: {
  itemConversation(itemId: string): string | undefined;
  conversation(id: string): { title: string } | undefined;
}): SearchContext => ({
  conversationOf: itemId => store.itemConversation(itemId),
  titleOf: conversation => store.conversation(conversation)?.title,
});

const snippet = (text: string) => plainSnippet(text).slice(0, SNIPPET_CHARS);

/** What a result opens: a message its conversation (none when that is gone), a memory or journal chunk its file. */
function hitOf(result: SearchResult, context: SearchContext): SearchHit | undefined {
  const at = result.date ? { at: result.date } : {};
  if (result.source === 'chat' && result.itemId) {
    const conversation = context.conversationOf(result.itemId);
    if (conversation === undefined) return undefined;
    return {
      kind: 'conversation',
      key: `conversation:${conversation}:${result.itemId}`,
      target: conversation,
      title: conversation === MAIN ? 'Main chat' : (context.titleOf(conversation) ?? ''),
      snippet: snippet(result.snippet),
      itemId: result.itemId,
      ...at,
    };
  }
  if (result.source === 'document') {
    // The id is the path, the title its file name; syncDocuments has dropped documents that are gone, and the row's
    // date is the file's mtime.
    if (!result.itemId?.startsWith(`${DOCS_DIR}/`)) return undefined;
    return {
      kind: 'doc',
      key: `doc:${result.itemId}`,
      target: result.itemId,
      title: result.itemId.slice(DOCS_DIR.length + 1, -3),
      snippet: snippet(result.snippet),
      ...at,
    };
  }
  if (result.source === 'chat' || !result.path) return undefined;
  return {
    kind: 'memory',
    key: `memory:${result.path}`,
    target: result.path,
    title: result.path,
    snippet: snippet(result.snippet),
    ...at,
  };
}

/** Hits in kind order (conversations, documents, memory), best first within each kind, one per message or file. */
export function searchHits(search: Pick<MemorySearch, 'search'>, context: SearchContext, query: string): SearchHit[] {
  const text = query.trim();
  if (text.length > MAX_QUERY_CHARS) throw new SearchRefusal(`A search is limited to ${MAX_QUERY_CHARS} characters.`);
  if (!text) return [];
  const byKind = new Map<SearchHitKind, SearchHit[]>(KIND_ORDER.map(kind => [kind, []]));
  const seen = new Set<string>();
  for (const result of search.search(text, { limit: 400, sources: ['chat', 'document', 'memory', 'journal'] })) {
    const hit = hitOf(result, context);
    if (!hit || seen.has(hit.key)) continue;
    const list = byKind.get(hit.kind)!;
    if (list.length >= HITS_PER_KIND) continue;
    seen.add(hit.key);
    list.push(hit);
  }
  return KIND_ORDER.flatMap(kind => byKind.get(kind)!);
}
