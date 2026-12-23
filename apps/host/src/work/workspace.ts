// The /work workspace put together: the box's file service (files.ts), and over it the uploads, the agent's documents
// and images, and workspace files for previews. The pages (server/pages.ts) and the agent's tools reach /work only
// through here.
import { join } from 'node:path';
import type { ChatItem } from '@mose/protocol';
import type { MemorySearch } from '../memory/search.ts';
import type { Providers } from '../model/providers.ts';
import { CHATGPT_SERVICE } from '../model/service-rules.ts';
import type { UsageLog } from '../model/usage.ts';
import type { HostTool } from '../tools/host-tool.ts';
import { Assets } from './assets.ts';
import { docTools } from './doc-tools.ts';
import { DocStore } from './docs.ts';
import type { WorkFiles } from './files.ts';
import { type ImageAccount, imageTool } from './image-tool.ts';
import { UploadIndex } from './upload-index.ts';
import { Uploads } from './uploads.ts';

export interface WorkspaceOptions {
  files: WorkFiles;
  /** The host's state directory: the upload index lives there (uploads.json). */
  stateDir: string;
  log(line: string): void;
  /** The saved provider: image_generate is offered while it is the `chatgpt` preset with an account signed in. */
  providers?: Pick<Providers, 'choiceOf' | 'chatgpt'> | undefined;
  /** Settings → Usage, where image_generate's tokens are counted. */
  usage?: Pick<UsageLog, 'record'> | undefined;
  /** The page's search index: the documents join it (doc_write keeps it current; indexDocuments catches up with
   * changes made another way). */
  search?: Pick<MemorySearch, 'updateDocument' | 'syncDocuments'> | undefined;
}

export class Workspace {
  readonly files: WorkFiles;
  readonly docs: DocStore;
  readonly uploads: Uploads;
  readonly assets: Assets;
  readonly #image: HostTool;
  readonly #providers: WorkspaceOptions['providers'];
  readonly #search: WorkspaceOptions['search'];

  constructor(options: WorkspaceOptions) {
    this.files = options.files;
    this.#providers = options.providers;
    this.docs = new DocStore(options.files);
    this.#search = options.search;
    if (this.#search) {
      const search = this.#search;
      this.docs.onWrite((doc, markdown) => search.updateDocument(doc, markdown));
      // Startup does not wait for the file service.
      void this.indexDocuments().then(ok => {
        if (!ok) options.log('[memory] document indexing deferred (workspace files unavailable)');
      });
    }
    this.uploads = new Uploads({
      files: options.files,
      index: new UploadIndex(join(options.stateDir, 'uploads.json'), options.log),
      log: options.log,
    });
    this.assets = new Assets({ files: options.files });
    const usage = options.usage;
    this.#image = imageTool({
      files: options.files,
      account: () => this.imageAccount(),
      // Made on the chat use's ChatGPT model, so counted as chat.
      ...(usage
        ? { usage: (use, turnId, model) => usage.record(use, { use: 'chat', service: CHATGPT_SERVICE, model }, turnId) }
        : {}),
    });
  }

  /** Brings the search index up to date with the documents folder; false (the index as it was) when it cannot. */
  async indexDocuments(): Promise<boolean> {
    if (!this.#search) return true;
    return this.#search.syncDocuments(this.docs).then(
      () => true,
      () => false,
    );
  }

  /** The account image_generate runs on: the ChatGPT sign-in's, while chat runs on it signed in; its chat model hosts
   * it. */
  imageAccount(): ImageAccount | undefined {
    const chat = this.#providers?.choiceOf('chat');
    const chatgpt = this.#providers?.chatgpt;
    if (chat?.preset !== 'chatgpt' || !chatgpt?.signedIn) return undefined;
    return { session: chatgpt.session, model: chat.model };
  }

  /**
   * The tools for a turn starting now: doc_write, doc_read and deck_write (`post` puts a written document's card into
   * its conversation), and image_generate while there is an account to make images on.
   */
  tools(post: (conversation: string, item: ChatItem, turnId: string) => void): HostTool[] {
    const tools = docTools({ docs: this.docs, files: this.files, post });
    return this.imageAccount() ? [...tools, this.#image] : tools;
  }

  close(): Promise<void> {
    return this.files.close();
  }
}
