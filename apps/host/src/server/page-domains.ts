// The page domains beyond the chat (pages.ts owns the socket, the chat and the shared steps): System Files, search,
// Activity's entry detail, the Library (/work), AI services and Usage, general settings and connectors, the ChatGPT
// sign-in, sign-ins, and the pieces not built yet, which answer `unavailable`. Each group answers `unavailable` too
// while the host runs without its dependency (the tests' hosts).
import type {
  ActivityDetail,
  ActivityEntry,
  ClientMessageKind,
  ClientMessageOf,
  ReviewState,
  SearchHit,
  ServerMessage,
  ServerMessageOf,
  SystemFileContent,
  UsageState,
  WorkspaceAsset,
} from '@mose/protocol';
import { InputError } from '../chat/conversation.ts';
import type { Connectors } from '../connectors/connectors.ts';
import { ConnectorRefusal } from '../connectors/settings.ts';
import { type CredentialVault, VaultRefusal } from '../credentials/vault.ts';
import type { Goals } from '../goals/goals.ts';
import { goalHandlers } from '../goals/page.ts';
import type { Ideas } from '../ideas/ideas.ts';
import { ideaHandlers } from '../ideas/page.ts';
import { SearchRefusal } from '../memory/search-hits.ts';
import { FileRefusal, type SystemFiles } from '../memory/system-files.ts';
import { type ChatGptAccount, ChatGptRefusal } from '../model/chatgpt-account.ts';
import { type Providers, ServiceRefusal } from '../model/providers.ts';
import { type RequestCards, RequestRefusal } from '../requests/cards.ts';
import { type RemoteAccess, RemoteAccessRefusal } from '../tailscale/remote-access.ts';
import { AssetRefusal } from '../work/assets.ts';
import { DocError } from '../work/docs.ts';
import { UploadRefusal } from '../work/upload-checks.ts';
import type { Workspace } from '../work/workspace.ts';
import type { HostSettings } from './host-settings.ts';
import { SettingsRefusal } from './settings.ts';
import { unavailableHandlers } from './unavailable.ts';

/** One handler per message kind, over the host's page type. */
export type PageHandlers<P> = {
  [K in ClientMessageKind]: (page: P, message: ClientMessageOf<K>) => void | Promise<void>;
};

export interface DomainDeps {
  /** System Files over the memory folder (files.*); without it those answer `unavailable`. */
  files?: Pick<SystemFiles, 'list' | 'read' | 'write' | 'restore'>;
  /** search.query over memory, the journal and the chats; without it that answers `unavailable`. */
  search?(query: string): SearchHit[] | Promise<SearchHit[]>;
  /** Activity (review/feed.ts): view, its rows (newest first, at most 100, no detail) and the review's state for
   * `activity` after welcome; detail, one row's for activity.get (undefined for a row no longer kept). Without it,
   * no `activity` and activity.get answers `unavailable`. */
  activity?: {
    view(): { entries: ActivityEntry[]; review: ReviewState };
    detail(id: string): ActivityDetail | undefined;
  };
  /** The /work workspace (work/workspace.ts): documents, uploads, workspace files and the files messages carry;
   * without it those answer `unavailable`. */
  workspace?: Pick<Workspace, 'docs' | 'uploads' | 'assets'>;
  /** Settings → AI services (services.*, uses.set, models.list); also `services.state` after welcome. Without it those
   * answer `unavailable`. */
  providers?: Pick<Providers, 'state' | 'add' | 'update' | 'remove' | 'setUse' | 'listModels' | 'models'> & {
    /** Settings → AI services → ChatGPT (chatgpt.*, model/chatgpt-account.ts); without it those answer `unavailable`. */
    chatgpt?: Pick<ChatGptAccount, 'state' | 'startSignIn' | 'paste' | 'cancel' | 'signOut' | 'planLimits'> | undefined;
  };
  /** Settings → Usage (usage.get: the totals, and by use; the ChatGPT plan's limits come from providers.chatgpt);
   * without it that answers `unavailable`. */
  usage?(): Pick<UsageState, 'tokens' | 'byUse'>;
  /** General settings (settings.*, server/host-settings.ts); without them those answer `unavailable`. */
  settings?: HostSettings['settings'];
  /** Settings → Devices → Remote access (tailscale/remote-access.ts); without it remoteAccess.* answers `unavailable`. */
  remoteAccess?: Pick<RemoteAccess, 'turnOn' | 'turnOff' | 'signOut' | 'share'>;
  /** The custom MCP servers (connectors.*); without them those answer `unavailable`. */
  connectors?: Pick<Connectors, 'state' | 'add' | 'setEnabled' | 'remove'>;
  /** Request cards (request.answer); without them that answers `unavailable`. */
  requests?: Pick<RequestCards, 'answer'>;
  /** Settings → Passwords over the vault (credentials.*); without it those answer `unavailable`. */
  credentials?: Pick<CredentialVault, 'list' | 'save' | 'delete'>;
  /** Goals (goal.*, goals/page.ts); also `agent.goals` after welcome. Without them those answer `unavailable`. */
  goals?: Pick<Goals, 'list' | 'detail' | 'setStatus'>;
  /** Ideas (ideas.*, ideas/page.ts); also `agent.ideas` after welcome. Without them those answer `unavailable`. */
  ideas?: Pick<Ideas, 'view' | 'refresh' | 'seen' | 'feedback' | 'start' | 'configure'>;
}

/** What the domains need from the socket: answer a page, answer `unavailable`, and resolve a conversation id. */
export interface PageIo<P> {
  reply(page: P, message: ServerMessage): void;
  notYet(page: P, requestId: string | undefined): void;
  /** The id of an open conversation (main when undefined); throws InputError when there is none. */
  conversationId(id: string | undefined): string;
}

/** Runs `run`; a refusal of class `Refusal` becomes an InputError (the page shows its text). */
function refusing<T>(Refusal: new (...args: never[]) => Error, run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof Refusal) throw new InputError(error.message);
    throw error;
  }
}

export async function refusingAsync<T>(Refusal: new (...args: never[]) => Error, value: Promise<T>): Promise<T> {
  try {
    return await value;
  } catch (error) {
    if (error instanceof Refusal) throw new InputError(error.message);
    throw error;
  }
}

export class PageDomains<P> {
  readonly #deps: DomainDeps;
  readonly #io: PageIo<P>;

  constructor(deps: DomainDeps, io: PageIo<P>) {
    this.#deps = deps;
    this.#io = io;
  }

  handlers() {
    return {
      ...this.#notYetHandlers(),
      ...this.#filesHandlers(),
      ...this.#searchHandlers(),
      ...this.#activityHandlers(),
      ...this.#modelHandlers(),
      ...this.#settingsHandlers(),
      ...this.#servicesHandlers(),
      ...this.#chatgptHandlers(),
      ...this.#signInHandlers(),
      ...this.#libraryHandlers(),
      ...goalHandlers(this.#deps.goals, this.#io),
      ...ideaHandlers(this.#deps.ideas, this.#io),
    };
  }

  /** The page messages not built in the host yet: each answers `unavailable` (unavailable.ts). One line per piece of
   * work: the work that builds a piece drops its line here and adds its own handlers. */
  #notYetHandlers() {
    const notYet = (page: P, requestId: string | undefined) => this.#io.notYet(page, requestId);
    return {
      // Workspace: Office previews (they need a LibreOffice container).
      ...unavailableHandlers(['office.preview'] as const, notYet),
    };
  }

  /** General settings and the custom MCP servers (server/host-settings.ts): a refusal (a bad zone, a server address
   * that is not https, one too many) reaches the page as an `input` error with its text. Settings changes answer
   * settings.saved; the new settings reach every page in `settings`. */
  #settingsHandlers(): Pick<
    PageHandlers<P>,
    | 'settings.get'
    | 'settings.set'
    | 'connectors.get'
    | 'connectors.addServer'
    | 'connectors.setEnabled'
    | 'connectors.removeServer'
    | 'remoteAccess.turnOn'
    | 'remoteAccess.turnOff'
    | 'remoteAccess.signOut'
    | 'remoteAccess.share'
  > {
    // Remote access: the change runs in the background (its state reaches every page in `settings`); a refusal (not
    // available on this host, not on yet) reaches this page as an `input` error with its text.
    const remote = (page: P, requestId: string, change: (r: NonNullable<DomainDeps['remoteAccess']>) => unknown) => {
      const access = this.#deps.remoteAccess;
      if (!access) return this.#io.notYet(page, requestId);
      refusing(RemoteAccessRefusal, () => void change(access));
      this.#io.reply(page, { t: 'settings.saved', requestId });
    };
    const connectors = (page: P, requestId: string, change: (c: NonNullable<DomainDeps['connectors']>) => unknown) => {
      const servers = this.#deps.connectors;
      if (!servers) return this.#io.notYet(page, requestId);
      refusing(ConnectorRefusal, () => change(servers));
      this.#io.reply(page, { t: 'connectors.state', requestId, ...servers.state() });
    };
    return {
      'settings.get': (page, message) => {
        const settings = this.#deps.settings;
        if (!settings) return this.#io.notYet(page, message.requestId);
        this.#io.reply(page, { t: 'settings', requestId: message.requestId, ...settings.state() });
      },
      'settings.set': (page, { t: _t, requestId, ...change }) => {
        const settings = this.#deps.settings;
        if (!settings) return this.#io.notYet(page, requestId);
        refusing(SettingsRefusal, () => settings.set(change));
        this.#io.reply(page, { t: 'settings.saved', requestId });
      },
      'connectors.get': (page, message) => connectors(page, message.requestId, () => {}),
      'connectors.addServer': (page, message) =>
        connectors(page, message.requestId, servers => servers.add(message.name, message.url)),
      'connectors.setEnabled': (page, message) =>
        connectors(page, message.requestId, servers => servers.setEnabled(message.id, message.enabled)),
      'connectors.removeServer': (page, message) =>
        connectors(page, message.requestId, servers => servers.remove(message.id)),
      'remoteAccess.turnOn': (page, { requestId }) => remote(page, requestId, access => access.turnOn()),
      'remoteAccess.turnOff': (page, { requestId }) => remote(page, requestId, access => access.turnOff()),
      'remoteAccess.signOut': (page, { requestId }) => remote(page, requestId, access => access.signOut()),
      'remoteAccess.share': (page, { requestId, mode }) => remote(page, requestId, access => access.share(mode)),
    };
  }

  /** Settings → AI services (model/providers.ts): a refusal (a missing key, a bad address, a use the service cannot
   * do) reaches the page as an `input` error with its text. Each answers services.state, which never carries a key;
   * every page gets it on a change (app.ts). services.listModels answers services.models. */
  #servicesHandlers(): Pick<
    PageHandlers<P>,
    'services.get' | 'services.add' | 'services.update' | 'services.remove' | 'services.listModels' | 'uses.set'
  > {
    type Services = NonNullable<DomainDeps['providers']>;
    const answer = (page: P, requestId: string, change: (services: Services) => string | undefined) => {
      const services = this.#deps.providers;
      if (!services) return this.#io.notYet(page, requestId);
      const added = refusing(ServiceRefusal, () => change(services));
      this.#io.reply(page, { t: 'services.state', requestId, ...services.state(), ...(added ? { added } : {}) });
    };
    return {
      'services.get': (page, { requestId }) => answer(page, requestId, () => {}),
      'services.add': (page, { requestId, preset, baseUrl, apiKey, can }) =>
        answer(page, requestId, services => services.add({ preset, baseUrl, apiKey, can })),
      'services.update': (page, { requestId, id, baseUrl, apiKey, can }) =>
        answer(page, requestId, services => void services.update({ id, baseUrl, apiKey, can })),
      'services.remove': (page, { requestId, id }) => answer(page, requestId, services => void services.remove(id)),
      'uses.set': (page, { requestId, use, choice }) =>
        answer(page, requestId, services => void services.setUse(use, choice)),
      'services.listModels': async (page, { t: _t, requestId, ...request }) => {
        const services = this.#deps.providers;
        if (!services) return this.#io.notYet(page, requestId);
        const { models, error } = await services.listModels(request);
        this.#io.reply(page, { t: 'services.models', requestId, models, ...(error ? { error } : {}) });
      },
    };
  }

  /** Settings → AI services → ChatGPT (model/chatgpt-account.ts): each answers chatgpt.state, which carries the account's
   * email and plan, never a token; every page gets it on a change (app.ts). A wrong paste reaches the page as an
   * `input` error with its text. */
  #chatgptHandlers(): Pick<
    PageHandlers<P>,
    'chatgpt.get' | 'chatgpt.signIn' | 'chatgpt.paste' | 'chatgpt.cancel' | 'chatgpt.signOut'
  > {
    type Account = NonNullable<NonNullable<DomainDeps['providers']>['chatgpt']>;
    const answer = async (page: P, requestId: string, change: (account: Account) => unknown) => {
      const account = this.#deps.providers?.chatgpt;
      if (!account) return this.#io.notYet(page, requestId);
      await refusingAsync(
        ChatGptRefusal,
        Promise.resolve().then(() => change(account)),
      );
      this.#io.reply(page, { t: 'chatgpt.state', requestId, ...account.state() });
    };
    return {
      'chatgpt.get': (page, { requestId }) => answer(page, requestId, () => {}),
      'chatgpt.signIn': (page, { requestId, method }) =>
        answer(page, requestId, account => account.startSignIn(method)),
      'chatgpt.paste': (page, { requestId, url }) => answer(page, requestId, account => account.paste(url)),
      'chatgpt.cancel': (page, { requestId }) => answer(page, requestId, account => account.cancel()),
      'chatgpt.signOut': (page, { requestId }) => answer(page, requestId, account => account.signOut()),
    };
  }

  /** The chat model's list (models.list: the chat use's service's chat models) and Settings → Usage (model/usage.ts).
   * A refusal (a service that does not answer) reaches the page as an `input` error with its text. */
  #modelHandlers(): Pick<PageHandlers<P>, 'models.list' | 'usage.get'> {
    const providers = () => this.#deps.providers;
    return {
      'models.list': async (page, { requestId }) => {
        const saved = providers();
        if (!saved) return this.#io.notYet(page, requestId);
        const models = await refusingAsync(ServiceRefusal, saved.models());
        this.#io.reply(page, { t: 'models.listing', requestId, models });
      },
      'usage.get': async (page, { requestId }) => {
        const usage = this.#deps.usage;
        if (!usage) return this.#io.notYet(page, requestId);
        const limits = await providers()?.chatgpt?.planLimits();
        this.#io.reply(page, { t: 'usage', requestId, ...usage(), ...(limits ? { limits } : {}) });
      },
    };
  }

  /**
   * Sign-ins: the answer to a request card (requests/cards.ts; the card's type checks it, and a sign-in card's
   * password goes to the vault and nowhere else) and Settings → Passwords (credentials/vault.ts; never a password
   * back). Refusals reach the page as `input` errors with their text.
   */
  #signInHandlers(): Pick<
    PageHandlers<P>,
    'request.answer' | 'credentials.list' | 'credentials.save' | 'credentials.delete'
  > {
    const listing = (page: P, requestId: string, vault: NonNullable<DomainDeps['credentials']>) =>
      this.#io.reply(page, { t: 'credentials.listing', requestId, credentials: vault.list() });
    return {
      'request.answer': (page, message) => {
        const requests = this.#deps.requests;
        if (!requests) return this.#io.notYet(page, message.requestId);
        refusing(RequestRefusal, () =>
          requests.answer(this.#io.conversationId(message.conversation), message.itemId, message.answer),
        );
        this.#io.reply(page, { t: 'request.answered', requestId: message.requestId, itemId: message.itemId });
      },
      'credentials.list': (page, message) => {
        const vault = this.#deps.credentials;
        if (!vault) return this.#io.notYet(page, message.requestId);
        listing(page, message.requestId, vault);
      },
      'credentials.save': (page, message) => {
        const vault = this.#deps.credentials;
        if (!vault) return this.#io.notYet(page, message.requestId);
        const { id, site, username, password } = message;
        refusing(VaultRefusal, () => vault.save({ id, site, username, password }));
        listing(page, message.requestId, vault);
      },
      'credentials.delete': (page, message) => {
        const vault = this.#deps.credentials;
        if (!vault) return this.#io.notYet(page, message.requestId);
        refusing(VaultRefusal, () => vault.delete(message.id));
        listing(page, message.requestId, vault);
      },
    };
  }

  /** Search (memory/search-hits.ts): a refusal (a query too long) reaches the page as an `input` error. */
  #searchHandlers(): Pick<PageHandlers<P>, 'search.query'> {
    return {
      'search.query': async (page, message) => {
        const search = this.#deps.search;
        if (!search) return this.#io.notYet(page, message.requestId);
        const hits = await refusingAsync(
          SearchRefusal,
          Promise.resolve().then(() => search(message.query)),
        );
        this.#io.reply(page, { t: 'search.results', requestId: message.requestId, query: message.query, hits });
      },
    };
  }

  /** Activity's entry detail (review/feed.ts detail): a row no longer kept (pruned, or its topic deleted) is an
   * `input` error. */
  #activityHandlers(): Pick<PageHandlers<P>, 'activity.get'> {
    return {
      'activity.get': (page, message) => {
        const activity = this.#deps.activity;
        if (!activity) return this.#io.notYet(page, message.requestId);
        const detail = activity.detail(message.id);
        if (!detail) throw new InputError('This activity is no longer kept.');
        this.#io.reply(page, { t: 'activity.detail', requestId: message.requestId, id: message.id, detail });
      },
    };
  }

  /** System Files (memory/system-files.ts): its refusals reach the page as `input` errors with their text. */
  #filesHandlers(): Pick<PageHandlers<P>, 'files.list' | 'files.read' | 'files.write' | 'files.restore'> {
    const files = () => this.#deps.files;
    const content = async (page: P, requestId: string, file: Promise<SystemFileContent>, saved?: true) => {
      const answer = await refusingAsync(FileRefusal, file);
      this.#io.reply(page, { t: 'files.content', requestId, ...(saved ? { saved } : {}), file: answer });
    };
    return {
      'files.list': (page, message) => {
        const system = files();
        if (!system) return this.#io.notYet(page, message.requestId);
        this.#io.reply(page, { t: 'files.listing', requestId: message.requestId, ...system.list() });
      },
      'files.read': (page, message) => {
        const system = files();
        if (!system) return this.#io.notYet(page, message.requestId);
        return content(page, message.requestId, system.read(message.path));
      },
      'files.write': (page, message) => {
        const system = files();
        if (!system) return this.#io.notYet(page, message.requestId);
        return content(page, message.requestId, system.write(message.path, message.content, message.version), true);
      },
      'files.restore': (page, message) => {
        const system = files();
        if (!system) return this.#io.notYet(page, message.requestId);
        return content(page, message.requestId, system.restore(message.path, message.hash, message.version), true);
      },
    };
  }

  /**
   * The Library (work/workspace.ts): documents, uploads and workspace files. Refusals reach the page as `input` errors
   * with their text; an asset's answer carries its own error code (`conflict` for a file changed since it was read).
   */
  #libraryHandlers(): Pick<
    PageHandlers<P>,
    | 'doc.list'
    | 'doc.get'
    | 'uploads.list'
    | 'uploads.add'
    | 'uploads.rename'
    | 'uploads.delete'
    | 'asset.get'
    | 'asset.save'
  > {
    const workspace = () => this.#deps.workspace;
    const listing = (page: P, requestId: string, uploads: ServerMessageOf<'uploads.listing'>['uploads']) =>
      this.#io.reply(page, { t: 'uploads.listing', requestId, uploads });
    const asset = async (page: P, requestId: string, read: () => Promise<WorkspaceAsset>) => {
      try {
        this.#io.reply(page, { t: 'asset.result', requestId, asset: await read() });
      } catch (error) {
        if (!(error instanceof AssetRefusal)) throw error;
        this.#io.reply(page, { t: 'asset.result', requestId, error: error.answer });
      }
    };
    return {
      'doc.list': async (page, message) => {
        const work = workspace();
        if (!work) return this.#io.notYet(page, message.requestId);
        const docs = await refusingAsync(DocError, work.docs.list());
        this.#io.reply(page, { t: 'doc.listing', requestId: message.requestId, docs });
      },
      'doc.get': async (page, message) => {
        const work = workspace();
        if (!work) return this.#io.notYet(page, message.requestId);
        const { docId, title, updatedAt, markdown } = await refusingAsync(DocError, work.docs.read(message.docId));
        this.#io.reply(page, {
          t: 'doc.content',
          requestId: message.requestId,
          doc: { docId, title, updatedAt, markdown },
        });
      },
      'uploads.list': (page, message) => {
        const work = workspace();
        if (!work) return this.#io.notYet(page, message.requestId);
        listing(page, message.requestId, work.uploads.list());
      },
      'uploads.add': async (page, message) => {
        const work = workspace();
        if (!work) return this.#io.notYet(page, message.requestId);
        const { uploads, added } = await refusingAsync(UploadRefusal, work.uploads.add(message.files));
        this.#io.reply(page, { t: 'uploads.listing', requestId: message.requestId, uploads, added });
      },
      'uploads.rename': (page, message) => {
        const work = workspace();
        if (!work) return this.#io.notYet(page, message.requestId);
        listing(
          page,
          message.requestId,
          refusing(UploadRefusal, () => work.uploads.rename(message.path, message.name)),
        );
      },
      'uploads.delete': async (page, message) => {
        const work = workspace();
        if (!work) return this.#io.notYet(page, message.requestId);
        listing(page, message.requestId, await refusingAsync(UploadRefusal, work.uploads.remove(message.path)));
      },
      'asset.get': (page, message) => {
        const work = workspace();
        if (!work) return this.#io.notYet(page, message.requestId);
        return asset(page, message.requestId, () => work.assets.get(message.path));
      },
      'asset.save': (page, message) => {
        const work = workspace();
        if (!work) return this.#io.notYet(page, message.requestId);
        return asset(page, message.requestId, () => work.assets.save(message.path, message.data, message.version));
      },
    };
  }
}
