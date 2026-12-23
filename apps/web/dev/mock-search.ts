// Search across the conversations and memory on the dev mock host (mock-domains.ts): a case-insensitive match of every
// word, hits shaped as the real host's (apps/host/src/memory/search-hits.ts): conversations first, then memory, at most
// eight of each, no documents yet. Dev only.
import { MAIN, plainSnippet, type SearchHit } from '@mose/protocol';
import { conversations, topics } from './mock-chat.ts';
import type { MockDomain } from './mock-domains.ts';
import { memoryFiles } from './mock-system-files.ts';

const HITS_PER_KIND = 8;

/** The text around the first word, on one line. */
function snippet(text: string, word: string): string {
  const plain = plainSnippet(text);
  const start = Math.max(0, plain.toLowerCase().indexOf(word) - 60);
  return plain.slice(start, start + 200).trim();
}

/** The messages of every conversation that hold every word, newest first in each. */
function chatHits(words: string[], matches: (text: string) => boolean): SearchHit[] {
  return [...conversations].flatMap(([id, conversation]) =>
    [...conversation.history].reverse().flatMap((item): SearchHit[] =>
      (item.kind === 'user' || item.kind === 'agent') && matches(item.text)
        ? [
            {
              kind: 'conversation',
              key: `conversation:${id}:${item.id}`,
              target: id,
              title: id === MAIN ? 'Main chat' : (topics.find(topic => topic.id === id)?.title ?? ''),
              snippet: snippet(item.text, words[0]!),
              itemId: item.id,
              ...(item.at ? { at: item.at } : {}),
            },
          ]
        : [],
    ),
  );
}

function searchAll(query: string): SearchHit[] {
  const words = query.toLowerCase().split(/\s+/u).filter(Boolean);
  if (!words.length) return [];
  const matches = (text: string) => words.every(word => text.toLowerCase().includes(word));
  const memory = memoryFiles()
    .filter(([, text]) => matches(text))
    .map(
      ([path, text]): SearchHit => ({
        kind: 'memory',
        key: `memory:${path}`,
        target: path,
        title: path,
        snippet: snippet(text, words[0]!),
      }),
    );
  return [...chatHits(words, matches).slice(0, HITS_PER_KIND), ...memory.slice(0, HITS_PER_KIND)];
}

export const search: MockDomain = {
  handlers: {
    'search.query': (client, { requestId, query }) => {
      if (query.trim().length > 200)
        return client.send({
          t: 'error',
          code: 'input',
          message: 'A search is limited to 200 characters.',
          requestId,
        });
      client.send({ t: 'search.results', requestId, query, hits: searchAll(query.trim()) });
    },
  },
};
