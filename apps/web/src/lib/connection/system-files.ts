// System Files' slice of the page's state and its requests: the memory folder's tree, a file's text, history and note,
// and writing or restoring it.
import type { ServerMessage, SystemFileContent, SystemFileEntry } from '@mose/protocol';
import type { DomainLink } from './domain.ts';

export interface SystemFilesSlice {
  /** The tree as last listed (System Files and the Library's search both read it); undefined until asked. */
  tree?: { folders: readonly string[]; files: readonly SystemFileEntry[] };
}

export const INITIAL_SYSTEM_FILES: SystemFilesSlice = {};

/** What the host pushes for System Files (nothing yet: everything here answers a request). */
export function systemFilesReducer(slice: SystemFilesSlice, _message: ServerMessage): SystemFilesSlice {
  return slice;
}

export class SystemFilesActions {
  readonly #link: DomainLink<SystemFilesSlice>;

  constructor(link: DomainLink<SystemFilesSlice>) {
    this.#link = link;
  }

  async list(): Promise<{ folders: string[]; files: SystemFileEntry[] }> {
    const { folders, files } = await this.#link.request({ t: 'files.list' }, 'files.listing');
    this.#link.update(slice => ({ ...slice, tree: { folders, files } }));
    return { folders, files };
  }

  async read(path: string): Promise<SystemFileContent> {
    return (await this.#link.request({ t: 'files.read', path }, 'files.content')).file;
  }

  /** version: the one the editor loaded; the host refuses a write over a newer file. */
  async write(path: string, content: string, version: string): Promise<SystemFileContent> {
    return (await this.#link.request({ t: 'files.write', path, content, version }, 'files.content')).file;
  }

  async restore(path: string, hash: string, version: string): Promise<SystemFileContent> {
    return (await this.#link.request({ t: 'files.restore', path, hash, version }, 'files.content')).file;
  }
}
