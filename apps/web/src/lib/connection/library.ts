// The Library's slice of the page's state and its requests: the agent's documents and the user's uploads.
import type { DocListing, ServerMessage, UploadFile, UploadListing } from '@mose/protocol';
import type { DomainLink } from './domain.ts';

/** An upload's bytes take time to go up. */
const UPLOAD_MS = 120_000;
const DELETE_MS = 60_000;

export interface LibrarySlice {
  /** The uploads as last listed (deleted ones included, for the chat's file chips); undefined until asked. */
  uploads?: readonly UploadListing[];
}

export const INITIAL_LIBRARY: LibrarySlice = {};

/** What the host pushes for the Library (nothing yet: everything here answers a request). */
export function libraryReducer(slice: LibrarySlice, _message: ServerMessage): LibrarySlice {
  return slice;
}

export class LibraryActions {
  readonly #link: DomainLink<LibrarySlice>;

  constructor(link: DomainLink<LibrarySlice>) {
    this.#link = link;
  }

  async listDocs(): Promise<DocListing[]> {
    return (await this.#link.request({ t: 'doc.list' }, 'doc.listing')).docs;
  }

  listUploads(): Promise<UploadListing[]> {
    return this.#uploads(this.#link.request({ t: 'uploads.list' }, 'uploads.listing'));
  }

  /**
   * The uploads the files became, in the order they were sent (a folder once), found by the paths the answer names:
   * the host cleans names, so a name may differ from the file's.
   */
  async addUploads(files: UploadFile[]): Promise<UploadListing[]> {
    const answer = this.#link.request({ t: 'uploads.add', files }, 'uploads.listing', UPLOAD_MS);
    const uploads = await this.#uploads(answer);
    const { added = [] } = await answer;
    return added.flatMap(path => uploads.find(upload => upload.path === path) ?? []);
  }

  renameUpload(path: string, name: string): Promise<UploadListing[]> {
    return this.#uploads(this.#link.request({ t: 'uploads.rename', path, name }, 'uploads.listing'));
  }

  deleteUpload(path: string): Promise<UploadListing[]> {
    return this.#uploads(this.#link.request({ t: 'uploads.delete', path }, 'uploads.listing', DELETE_MS));
  }

  /** Every uploads.listing is the whole list: kept for the chat's file chips too. */
  async #uploads(answer: Promise<{ uploads: UploadListing[] }>): Promise<UploadListing[]> {
    const { uploads } = await answer;
    this.#link.update(slice => ({ ...slice, uploads }));
    return uploads;
  }
}
