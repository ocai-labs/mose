// Previews' slice of the page's state and their requests: a document's text, a workspace file's bytes, an Office file
// as PDF, and an edited file written back.
import type { DocContent, ServerMessage, WorkspaceAsset } from '@mose/protocol';
import type { DomainLink } from './domain.ts';
import { HostError } from './transport.ts';

/** Reading a large file, or converting an Office file, takes a while. */
const ASSET_MS = 45_000;
const OFFICE_MS = 120_000;

/** Nothing kept yet: the previews hold what they read themselves. */
export type PreviewSlice = Readonly<Record<string, never>>;

export const INITIAL_PREVIEW: PreviewSlice = {};

/** What the host pushes for previews (nothing yet: everything here answers a request). */
export function previewReducer(slice: PreviewSlice, _message: ServerMessage): PreviewSlice {
  return slice;
}

/** An asset.result or office.result: the asset, or its error as a HostError. */
function assetOf(answer: { asset?: WorkspaceAsset; error?: { code: string; message: string } }): WorkspaceAsset {
  if (answer.asset) return answer.asset;
  throw new HostError(answer.error?.code ?? 'internal', answer.error?.message ?? '');
}

export class PreviewActions {
  readonly #link: DomainLink<PreviewSlice>;

  constructor(link: DomainLink<PreviewSlice>) {
    this.#link = link;
  }

  async getDoc(docId: string): Promise<DocContent> {
    return (await this.#link.request({ t: 'doc.get', docId }, 'doc.content')).doc;
  }

  async getAsset(path: string): Promise<WorkspaceAsset> {
    return assetOf(await this.#link.request({ t: 'asset.get', path }, 'asset.result', ASSET_MS));
  }

  async saveAsset(path: string, data: string, version: string): Promise<WorkspaceAsset> {
    return assetOf(await this.#link.request({ t: 'asset.save', path, data, version }, 'asset.result', ASSET_MS));
  }

  async officePreview(path: string, version?: string): Promise<WorkspaceAsset> {
    const message = { t: 'office.preview' as const, path, ...(version ? { version } : {}) };
    return assetOf(await this.#link.request(message, 'office.result', OFFICE_MS));
  }
}
