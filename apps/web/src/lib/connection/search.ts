// Search's slice of the page's state and its request: one query across conversations, documents and memory.
import type { SearchHit, ServerMessage } from '@mose/protocol';
import type { DomainLink } from './domain.ts';

/** Nothing kept yet: the search dialog holds its own results. */
export type SearchSlice = Readonly<Record<string, never>>;

export const INITIAL_SEARCH: SearchSlice = {};

/** What the host pushes for search (nothing: it only answers). */
export function searchReducer(slice: SearchSlice, _message: ServerMessage): SearchSlice {
  return slice;
}

export class SearchActions {
  readonly #link: DomainLink<SearchSlice>;

  constructor(link: DomainLink<SearchSlice>) {
    this.#link = link;
  }

  async query(query: string): Promise<SearchHit[]> {
    return (await this.#link.request({ t: 'search.query', query }, 'search.results')).hits;
  }
}
