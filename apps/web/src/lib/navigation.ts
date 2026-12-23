// Which page Main shows, which Library section, and where a search hit leads. Pure; the pages themselves are in
// pages.tsx, what fills each slot in layout.ts.
import type { SearchHit } from '@mose/protocol';
import type { PageId } from '@/components/pages.tsx';

/**
 * The Library's sections, as its navigation lists them: the Files group (Documents, Folders, Other files), the Media
 * group (Images, Videos, Audio), each but Documents only once it holds something, then System files at the bottom.
 */
export type LibrarySection = 'documents' | 'folders' | 'other' | 'images' | 'videos' | 'audio' | 'files';

export interface NavState {
  page: PageId;
  /** The Library section shown; kept while the user is on other pages. */
  section: LibrarySection;
  /** What the Library's search box holds; while it is not empty Main shows the results across sections. */
  query: string;
  /** The system file to show (memory/…), when System files was opened at one. */
  file?: string;
  /** Counts openFile calls, so opening the same file again still selects it. */
  fileSeq?: number;
  /** The uploaded folder Library → Folders shows the files of (its /work/uploads path). */
  folder?: string;
}
export type NavAction =
  | { type: 'page'; page: PageId }
  /** A conversation was opened anywhere (list, card, toast, search): the chat comes back. */
  | { type: 'conversation' }
  | { type: 'section'; section: LibrarySection }
  | { type: 'query'; query: string }
  | { type: 'file'; path: string }
  | { type: 'folder'; path: string | undefined };

export const initialNav: NavState = { page: 'chat', section: 'documents', query: '' };

const withoutFolder = ({ folder: _folder, ...state }: NavState): NavState => state;

export function navigate(state: NavState, action: NavAction): NavState {
  switch (action.type) {
    case 'page':
      return action.page === state.page ? state : { ...state, page: action.page };
    case 'conversation':
      return state.page === 'chat' ? state : { ...state, page: 'chat' };
    case 'section':
      // Picking a section leaves the search, and any folder that was open.
      return { ...withoutFolder(state), page: 'library', section: action.section, query: '' };
    case 'folder':
      return action.path
        ? { ...state, page: 'library', section: 'folders', query: '', folder: action.path }
        : withoutFolder(state);
    case 'query':
      return action.query === state.query ? state : { ...state, query: action.query };
    case 'file':
      return {
        ...state,
        page: 'library',
        section: 'files',
        query: '',
        file: action.path,
        fileSeq: (state.fileSeq ?? 0) + 1,
      };
  }
}

export type HitTarget =
  | { type: 'conversation'; id: string }
  | { type: 'doc'; docId: string; title: string }
  | { type: 'file'; path: string };

/** A conversation hit opens it (main or the topic), a document its viewer, a memory hit Library → System files at that file. */
export function hitTarget(hit: Pick<SearchHit, 'kind' | 'target' | 'title'>): HitTarget {
  if (hit.kind === 'doc') return { type: 'doc', docId: hit.target, title: hit.title };
  if (hit.kind === 'memory') return { type: 'file', path: hit.target };
  return { type: 'conversation', id: hit.target };
}
