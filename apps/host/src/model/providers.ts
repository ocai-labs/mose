// Settings → AI services: the services this host is connected to (a ChatGPT sign-in, API
// keys, services on this computer) and the model each use runs on, kept in <stateDir>/services.json (services-file.ts;
// made from provider.json, voice.json or .env on the first start: services-migrate.ts). A change takes effect at the
// next turn or utterance (each asks for its model when it starts), with no restart.
//
// The rest of the host asks here for the chat model (chat(): undefined blocks Send), the browser agent's (browser():
// undefined, the chat agent drives the browser itself) and background work's (background(): undefined, the chat
// model), and for speech input's service (sttService()). Each comes from its use's service:
// - The ChatGPT sign-in (`chatgpt`, added when a sign-in succeeds; chatgpt-account.ts) runs the account's models; the
//   chat and background models also get the plan's own tools (its web search; the browser agent needs none). While
//   it is signed out the service stays, marked signed-out, and the uses on it have no model.
// - Any other service: its address and key through provider.ts (selectModel).
// The key rules are service-rules.ts's; only the preset, the address, the models and a key's last 4 characters reach a
// page or a log. Each model's context window is the one its service's list gives, kept per service and model; a
// service that does not say leaves it to MOSE_CONTEXT_WINDOW (config.ts contextSize).
import { chatgptTools, DEFAULT_MODEL } from '@mose/chatgpt';
import type { ModelOption, ServerMessage, ServiceModel, ServiceSummary, Use, UseChoice, Uses } from '@mose/protocol';
import type { Redactor } from '../shared/redact.ts';
import { speechInput } from '../voice/speech-input.ts';
import type { SttService } from '../voice/stt.ts';
import type { ChatGptAccount } from './chatgpt-account.ts';
import { accountModels, type ListedModel, readModels, serviceModel } from './model-lists.ts';
import { type ModelChoice, selectModel, withEffort } from './provider.ts';
import {
  addedService,
  checkedUse,
  type ServiceAdd,
  type ServiceUpdate,
  updatedService,
  usesStill,
} from './service-changes.ts';
import {
  CHATGPT_BASE_URL,
  CHATGPT_SERVICE,
  capabilitiesOf,
  keyForListing,
  keylessPreset,
  normalBaseUrl,
  onAccount,
  presetOf,
  type SavedService,
  ServiceRefusal,
  serviceNote,
  validBaseUrl,
} from './service-rules.ts';
import { type SavedServices, writeServices } from './services-file.ts';
import { type LoadOptions, loadServices } from './services-migrate.ts';

export { ServiceRefusal } from './service-rules.ts';

/** The uses that run on a language model. */
export type ModelUse = Exclude<Use, 'stt'>;

/** services.listModels: a saved service (id), or one being added (preset, baseUrl, apiKey). */
export interface ModelsRequest {
  id?: string | undefined;
  preset?: string | undefined;
  baseUrl?: string | undefined;
  apiKey?: string | undefined;
}

export interface ProvidersOptions {
  /** <stateDir>/services.json (provider.json and voice.json beside it are carried over once). */
  file: string;
  /** With nothing to carry over: the AI Gateway from .env (services-migrate.ts). */
  fallback?: LoadOptions['fallback'];
  log(line: string): void;
  /** The ChatGPT account the `chatgpt` service runs on (Settings → AI services → ChatGPT signs in); without it chatgpt.*
   * answers `unavailable`. */
  chatgpt?: ChatGptAccount;
  /** Tests replace the model lists' requests. */
  fetch?: typeof fetch;
  /** Read the model lists of the services the uses are on for their context windows whenever they change (the host
   * does; without it a window is known only once a page lists the models). */
  readWindows?: boolean;
}

/** The services a page sees: never a key, only its last 4 characters. */
export function serviceSummary(service: SavedService, signedIn: boolean): ServiceSummary {
  const last4 = service.apiKey?.slice(-4);
  return {
    id: service.id,
    preset: service.preset,
    baseUrl: service.baseUrl,
    ...(last4 ? { last4 } : {}),
    can: capabilitiesOf(service),
    ...(service.id === CHATGPT_SERVICE && !signedIn ? { problem: 'signed-out' as const } : {}),
  };
}

export class Providers {
  readonly #options: ProvidersOptions;
  #saved: SavedServices;
  #models: Record<ModelUse, ModelChoice | undefined> = { chat: undefined, browser: undefined, background: undefined };
  /** The context windows the services' lists gave, by service id and model id. */
  #windows = new Map<string, number>();
  /** The service each saved service's windows were last read for (read again once it changes). */
  readonly #readFor = new Map<string, SavedService>();
  readonly #listeners = new Set<() => void>();

  constructor(options: ProvidersOptions) {
    this.#options = options;
    this.#saved = loadServices(options);
    const chatgpt = options.chatgpt;
    // A ChatGPT account signed in before services.json knew of it is one of the services.
    if (chatgpt?.signedIn && !this.#service(CHATGPT_SERVICE)) this.#addChatGpt(false);
    else this.#build();
    // A sign-in adds the ChatGPT service (and, with no chat model yet, chats on it); a sign-out marks it (new tokens
    // change nothing).
    let signedIn = chatgpt?.signedIn;
    chatgpt?.subscribe(() => {
      if (chatgpt.signedIn === signedIn) return;
      signedIn = chatgpt.signedIn;
      this.#readFor.delete(CHATGPT_SERVICE);
      if (signedIn && !this.#service(CHATGPT_SERVICE)) return this.#addChatGpt(true);
      if (!this.#service(CHATGPT_SERVICE)) return;
      this.#build();
      this.#notify();
    });
  }

  /** The ChatGPT account the `chatgpt` service runs on, if this host has one. */
  get chatgpt(): ChatGptAccount | undefined {
    return this.#options.chatgpt;
  }

  /** The chat model now; undefined blocks Send (`noModel`). */
  chat(): ModelChoice | undefined {
    return this.#models.chat;
  }

  /** The model the browser agent runs on; undefined: no separate browser model (the chat agent drives the browser). */
  browser(): ModelChoice | undefined {
    return this.#models.browser;
  }

  /** The model background work runs on (hidden calls, the turns the host starts); undefined: the chat model. */
  background(): ModelChoice | undefined {
    return this.#models.background;
  }

  /** A use's pick and its service's preset; undefined when the use is empty. */
  choiceOf(use: Use): (UseChoice & { preset: SavedService['preset'] }) | undefined {
    const choice = this.#saved.uses[use];
    const service = choice && this.#service(choice.service);
    return choice && service ? { ...choice, preset: service.preset } : undefined;
  }

  /**
   * The context window of `use`'s model as its service's list gives it; undefined when the list does not say, or has
   * not been read yet (it is read when the uses change, and with every model list).
   */
  contextWindow(use: ModelUse = 'chat'): number | undefined {
    const choice = this.#saved.uses[use];
    return choice && this.#windows.get(windowKey(choice.service, choice.model));
  }

  /** Every saved key, for the redactor (none ever reaches a page or a log). */
  secrets(): string[] {
    return this.#saved.services.flatMap(service => (service.apiKey ? [service.apiKey] : []));
  }

  /** services.state's fields. */
  state(): { services: ServiceSummary[]; uses: Uses } {
    const signedIn = this.#options.chatgpt?.signedIn ?? false;
    return {
      services: this.#saved.services.map(service => serviceSummary(service, signedIn)),
      uses: { ...this.#saved.uses },
    };
  }

  /** Called after every change (the pages' services.state and model, Send's `noModel`, the redactor). */
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Its keys join the secrets kept out of what the model and pages see, as they change; on each change `changed` runs
   * and every page gets services.state (whether the composer's microphone can listen among it). */
  share(redactor: Pick<Redactor, 'add'>, broadcast: (message: ServerMessage) => void, changed: () => void): void {
    const hide = () => {
      for (const secret of this.secrets()) redactor.add(secret);
    };
    hide();
    this.subscribe(() => {
      hide();
      changed();
      broadcast({ t: 'services.state', ...this.state() });
    });
  }

  /** services.add: saves a new service and its key; its id. A ServiceRefusal saves nothing. */
  add(change: ServiceAdd): string {
    const service = addedService(this.#saved.services, change);
    this.#write({ ...this.#saved, services: [...this.#saved.services, service] });
    this.#options.log(`[services] Added ${serviceNote(service)}`);
    return service.id;
  }

  /** services.update: a new address, key or capabilities; the uses it can no longer do become empty. */
  update(change: ServiceUpdate): void {
    const current = this.#known(change.id);
    const next = updatedService(current, change);
    const services = this.#saved.services.map(service => (service.id === next.id ? next : service));
    this.#write({ services, uses: usesStill(services, this.#saved.uses) });
    this.#options.log(`[services] Changed ${serviceNote(next)}`);
  }

  /** services.remove: the service and its key are forgotten, and the uses on it become empty. The ChatGPT service also
   * signs out. */
  remove(id: string): void {
    const current = this.#known(id);
    const services = this.#saved.services.filter(service => service.id !== id);
    this.#write({ services, uses: usesStill(services, this.#saved.uses) });
    this.#options.log(`[services] Removed ${serviceNote(current)}`);
    if (id === CHATGPT_SERVICE) this.#options.chatgpt?.signOut();
  }

  /** uses.set: the model `use` runs on from the next turn or utterance; null leaves it empty. */
  setUse(use: Use, choice: UseChoice | null): void {
    const uses = { ...this.#saved.uses };
    if (choice === null) delete uses[use];
    else {
      const checked = checkedUse(this.#saved.services, use, choice);
      if (checked.service === CHATGPT_SERVICE && !this.#options.chatgpt?.signedIn)
        throw new ServiceRefusal('Sign in to ChatGPT first.');
      uses[use] = checked;
    }
    this.#write({ ...this.#saved, uses });
    const service = choice && this.#service(choice.service);
    this.#options.log(
      service && uses[use]
        ? `[services] ${use} on ${uses[use].model} (${serviceNote(service)})${uses[use].effort ? `, effort ${uses[use].effort}` : ''}`
        : `[services] ${use}: none`,
    );
  }

  /** services.listModels: the models of a saved service or of one being added, by what each does, or why they could
   * not be read. */
  async listModels(request: ModelsRequest): Promise<{ models: ServiceModel[]; error?: string }> {
    try {
      if (request.id !== undefined) return { models: await this.#serviceModels(this.#known(request.id)) };
      const preset = presetOf(request.preset);
      if (!preset) throw new ServiceRefusal('Unknown service.');
      if (onAccount(preset)) return { models: accountModels(await this.#accountModels()) };
      const baseUrl = normalBaseUrl(request.baseUrl ?? '');
      if (!validBaseUrl(baseUrl)) throw new ServiceRefusal('Enter the service address, starting with https://');
      const key = keylessPreset(preset) ? undefined : keyForListing(baseUrl, request.apiKey);
      const only = preset.can.length === 1 ? preset.can[0] : undefined;
      return { models: (await this.#readList(preset.id, baseUrl, key, only)).map(serviceModel) };
    } catch (error) {
      if (error instanceof ServiceRefusal) return { models: [], error: error.message };
      throw error;
    }
  }

  /** models.list: the chat use's service's chat models (none without one). Throws a ServiceRefusal. */
  async models(): Promise<ModelOption[]> {
    const choice = this.#saved.uses.chat;
    const service = choice && this.#service(choice.service);
    if (!service) return [];
    return (await this.#serviceModels(service))
      .filter(model => model.can === 'chat')
      .map(({ can: _can, streaming: _streaming, ...option }) => option);
  }

  /** Speech input's service with its key, for an utterance; undefined when none is picked. Throws SttError no-key. */
  sttService(): SttService | undefined {
    const choice = this.#saved.uses.stt;
    return speechInput(
      choice && this.#service(choice.service),
      choice?.model,
      this.#options.chatgpt?.signedIn ?? false,
    );
  }

  #service(id: string): SavedService | undefined {
    return this.#saved.services.find(service => service.id === id);
  }

  /** The saved service `id`; a ServiceRefusal when there is none. */
  #known(id: string): SavedService {
    const service = this.#service(id);
    if (!service) throw new ServiceRefusal('That service is no longer connected.');
    return service;
  }

  /** The ChatGPT sign-in as a service; `chat`: it also becomes the chat model's service when chat has none. */
  #addChatGpt(chat: boolean) {
    const service: SavedService = { id: CHATGPT_SERVICE, preset: 'chatgpt', baseUrl: CHATGPT_BASE_URL };
    const uses = { ...this.#saved.uses };
    if (chat && !uses.chat) uses.chat = { service: CHATGPT_SERVICE, model: DEFAULT_MODEL };
    this.#write({ services: [...this.#saved.services, service], uses });
    this.#options.log(
      `[services] Added ChatGPT${uses.chat?.service === CHATGPT_SERVICE ? `; chat on ${uses.chat.model}` : ''}`,
    );
  }

  /** The signed-in account's models; a ServiceRefusal when nobody is signed in. */
  async #accountModels() {
    const chatgpt = this.#options.chatgpt;
    if (!chatgpt?.signedIn) throw new ServiceRefusal('Sign in to ChatGPT first.');
    try {
      return await chatgpt.models();
    } catch {
      throw new ServiceRefusal('The ChatGPT sign-in has ended. Sign in again.');
    }
  }

  /** A model list; a local speech service that does not list its models has none (the page takes a typed name). */
  async #readList(preset: string, baseUrl: string, key: string | undefined, only: ListedModel['can'] | undefined) {
    try {
      return await readModels(baseUrl, key, this.#options.fetch, only);
    } catch (error) {
      if (preset === 'local-stt' && error instanceof ServiceRefusal) return [];
      throw error;
    }
  }

  /** A saved service's models, its windows learnt on the way. */
  async #serviceModels(service: SavedService): Promise<ServiceModel[]> {
    if (service.preset === 'chatgpt') return accountModels(this.#learn(service, await this.#accountModels()));
    const can = capabilitiesOf(service);
    const listed = await this.#readList(
      service.preset,
      service.baseUrl,
      service.apiKey,
      can.length === 1 ? can[0] : undefined,
    );
    return this.#learn(service, listed).map(serviceModel);
  }

  /** Keeps the windows a list of `service`'s models gives (a list of a service since changed or removed is ignored). */
  #learn<T extends { id: string; contextWindow?: number }>(service: SavedService, models: T[]): T[] {
    if (this.#service(service.id) !== service) return models;
    for (const model of models)
      if (model.contextWindow) this.#windows.set(windowKey(service.id, model.id), model.contextWindow);
    return models;
  }

  /** The models for the uses as saved now, and (readWindows) their services' windows. */
  #build() {
    const signedIn = this.#options.chatgpt?.signedIn ?? false;
    for (const use of ['chat', 'browser', 'background'] as const) this.#models[use] = this.#choose(use, signedIn);
    if (this.#options.readWindows) this.#readWindows();
  }

  #choose(use: ModelUse, signedIn: boolean): ModelChoice | undefined {
    const choice = this.#saved.uses[use];
    const service = choice && this.#service(choice.service);
    if (!choice || !service) return undefined;
    if (service.preset !== 'chatgpt')
      return withEffort({ ...selectModel(service, choice.model), service: service.id }, choice.effort);
    const chatgpt = this.#options.chatgpt;
    if (!chatgpt || !signedIn) return undefined;
    // The chat agent searches the web on the plan; the browser agent browses and needs no search.
    const tools = use === 'browser' ? {} : { tools: chatgptTools() };
    return withEffort(
      { id: choice.model, model: chatgpt.model(choice.model), service: service.id, ...tools },
      choice.effort,
    );
  }

  /** Reads each used service's list once for its windows, in the background; a failure leaves the fallback. */
  #readWindows() {
    const signedIn = this.#options.chatgpt?.signedIn ?? false;
    for (const use of ['chat', 'browser', 'background'] as const) {
      const choice = this.#saved.uses[use];
      const service = choice && this.#service(choice.service);
      if (!service || this.#readFor.get(service.id) === service) continue;
      if (service.preset === 'chatgpt' && !signedIn) continue;
      this.#readFor.set(service.id, service);
      // The window stays MOSE_CONTEXT_WINDOW until a list is read (a page's list reads one too).
      this.#serviceModels(service).catch(() => {});
    }
  }

  #write(next: SavedServices) {
    writeServices(this.#options.file, next);
    // The windows of a service that changed or went are not its windows any more.
    for (const [key] of this.#windows) {
      const id = key.slice(0, key.indexOf('\n'));
      const before = this.#service(id);
      if (next.services.find(service => service.id === id) !== before) this.#windows.delete(key);
    }
    this.#saved = next;
    this.#build();
    this.#notify();
  }

  #notify() {
    for (const listener of this.#listeners) {
      try {
        listener();
      } catch (error) {
        this.#options.log(`[services] ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
}

const windowKey = (service: string, model: string) => `${service}\n${model}`;
