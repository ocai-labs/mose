// Settings → AI services' slice of the page's state and its requests: the services this
// host is connected to and the model each use picks. The host answers every services.* and uses.set with
// services.state, and also sends it to every page whenever it changes, so the composer's microphone knows whether it
// can listen. The models each saved service lists are kept here too, so a use's picker shows them at once while they
// are asked for again.
import type {
  ClientMessageOf,
  ServerMessage,
  ServerMessageOf,
  ServiceModel,
  ServicePresetId,
  ServiceSummary,
  Use,
  UseChoice,
  Uses,
} from '@mose/protocol';
import type { DomainLink } from './domain.ts';

/** Adding a service and listing models wait for the service itself, which may take a while. */
const SERVICE_MS = 60_000;

export interface ServicesState {
  services: ServiceSummary[];
  uses: Uses;
}

/** A model list as last read for one service, or why it could not be read. */
export interface ModelList {
  models: ServiceModel[];
  error?: string | undefined;
}

export interface ServicesSlice {
  /** What the host last said (services.state); undefined until it says anything. */
  state?: ServicesState;
  /** Each saved service's models as last read, by modelsKey (another address or key lists other models). */
  models?: Readonly<Record<string, ModelList>>;
}

export const INITIAL_SERVICES: ServicesSlice = {};

/** Which saved service a model list belongs to: the same service with another address or key lists other models. */
export const modelsKey = (service: Pick<ServiceSummary, 'id' | 'baseUrl' | 'last4' | 'problem'>) =>
  `${service.id} ${service.baseUrl} ${service.last4 ?? ''} ${service.problem ?? ''}`;

/** A services.state message without its message fields. */
function stateOf({ services, uses }: ServerMessageOf<'services.state'>): ServicesState {
  return { services, uses };
}

export function servicesReducer(slice: ServicesSlice, message: ServerMessage): ServicesSlice {
  return message.t === 'services.state' ? { ...slice, state: stateOf(message) } : slice;
}

/** A new service: a preset, its address, its key (not for a keyless one), and for custom what it can do. */
export type ServiceAdd = Omit<ClientMessageOf<'services.add'>, 't' | 'requestId'>;
/** A change to a saved service; an address changed without a key drops the saved key. */
export type ServiceUpdate = Omit<ClientMessageOf<'services.update'>, 't' | 'requestId'>;
/** Whose models to list: a saved service, or one being added (its preset, address and key). */
export type ModelsOf = { id: string } | { preset: ServicePresetId; baseUrl: string; apiKey?: string | undefined };

export class ServicesActions {
  readonly #link: DomainLink<ServicesSlice>;

  constructor(link: DomainLink<ServicesSlice>) {
    this.#link = link;
  }

  #answered(message: ServerMessageOf<'services.state'>): ServicesState {
    const state = stateOf(message);
    this.#link.update(slice => ({ ...slice, state }));
    return state;
  }

  async get(): Promise<ServicesState> {
    return this.#answered(await this.#link.request({ t: 'services.get' }, 'services.state'));
  }

  /** The new state, and the id the host gave the new service. */
  async add(service: ServiceAdd): Promise<{ state: ServicesState; added?: string }> {
    const answer = await this.#link.request({ t: 'services.add', ...service }, 'services.state', SERVICE_MS);
    return { state: this.#answered(answer), ...(answer.added ? { added: answer.added } : {}) };
  }

  async update(change: ServiceUpdate): Promise<ServicesState> {
    return this.#answered(await this.#link.request({ t: 'services.update', ...change }, 'services.state', SERVICE_MS));
  }

  /** Removes a service (ChatGPT: also signs out); the uses on it become empty. */
  async remove(id: string): Promise<ServicesState> {
    return this.#answered(await this.#link.request({ t: 'services.remove', id }, 'services.state'));
  }

  /** Picks a use's model (null: none). Not named useX: a use- name reads as a React hook to the linter. */
  async setUse(use: Use, choice: UseChoice | null): Promise<ServicesState> {
    return this.#answered(await this.#link.request({ t: 'uses.set', use, choice }, 'services.state'));
  }

  /** A service's models by capability, or why they could not be read; a saved service's are kept in the slice. */
  async listModels(of: ModelsOf, saved?: ServiceSummary): Promise<ModelList> {
    const target =
      'id' in of
        ? { id: of.id }
        : { preset: of.preset, baseUrl: of.baseUrl, ...(of.apiKey ? { apiKey: of.apiKey } : {}) };
    const answer = await this.#link.request({ t: 'services.listModels', ...target }, 'services.models', SERVICE_MS);
    const list: ModelList = { models: answer.models, ...(answer.error ? { error: answer.error } : {}) };
    if (saved) this.#link.update(slice => ({ ...slice, models: { ...slice.models, [modelsKey(saved)]: list } }));
    return list;
  }
}
