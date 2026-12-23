// Settings' slice of the page's state and its requests: general settings, token use, the password vault, custom MCP
// servers and remote access. The AI services (models, speech input) are services.ts.
import type {
  ClientMessageOf,
  ConnectorsState,
  CredentialEntry,
  RemoteAccessMode,
  ServerMessage,
  ServerMessageOf,
  SettingsState,
  UsageState,
} from '@mose/protocol';
import type { DomainLink } from './domain.ts';

/** A connector's server may take a while to answer. */
const CONNECTOR_MS = 60_000;

export interface SettingsSlice {
  /** The host's settings (settings, pushed on every change); undefined until it sends them. */
  state?: SettingsState;
}

export const INITIAL_SETTINGS: SettingsSlice = {};

/** A settings message without its message fields. */
function stateOf(message: ServerMessageOf<'settings'>): SettingsState {
  const { t: _t, requestId: _requestId, ...state } = message;
  return state;
}

export function settingsReducer(slice: SettingsSlice, message: ServerMessage): SettingsSlice {
  switch (message.t) {
    case 'settings':
      return { ...slice, state: stateOf(message) };
    default:
      return slice;
  }
}

/** What settings.set changes; null goes back to the default. */
export type SettingsChange = Omit<ClientMessageOf<'settings.set'>, 't' | 'requestId'>;
/** Settings → Passwords: a new sign-in (site, username, password) or a change to a saved one (id). */
export type CredentialChange =
  | { site: string; username: string; password: string }
  | { id: string; username: string; password?: string };
export type RemoteAccessCommand = 'remoteAccess.turnOn' | 'remoteAccess.turnOff' | 'remoteAccess.signOut';

/** A connectors.state answer without its message fields. */
function connectorsOf({ servers, updatedAt }: ServerMessageOf<'connectors.state'>): ConnectorsState {
  return { servers, updatedAt };
}

export class SettingsActions {
  readonly #link: DomainLink<SettingsSlice>;

  constructor(link: DomainLink<SettingsSlice>) {
    this.#link = link;
  }

  async get(): Promise<SettingsState> {
    const state = stateOf(await this.#link.request({ t: 'settings.get' }, 'settings'));
    this.#link.update(slice => ({ ...slice, state }));
    return state;
  }

  /** The new settings follow in `settings`. */
  async set(change: SettingsChange): Promise<void> {
    await this.#link.request({ t: 'settings.set', ...change }, 'settings.saved');
  }

  async usage(): Promise<UsageState> {
    const { tokens, limits, byUse } = await this.#link.request({ t: 'usage.get' }, 'usage');
    return { tokens, ...(limits ? { limits } : {}), ...(byUse ? { byUse } : {}) };
  }

  async credentials(): Promise<CredentialEntry[]> {
    return (await this.#link.request({ t: 'credentials.list' }, 'credentials.listing')).credentials;
  }

  async saveCredential(change: CredentialChange): Promise<CredentialEntry[]> {
    return (await this.#link.request({ t: 'credentials.save', ...change }, 'credentials.listing')).credentials;
  }

  async deleteCredential(id: string): Promise<CredentialEntry[]> {
    return (await this.#link.request({ t: 'credentials.delete', id }, 'credentials.listing')).credentials;
  }

  async connectors(): Promise<ConnectorsState> {
    return connectorsOf(await this.#link.request({ t: 'connectors.get' }, 'connectors.state', CONNECTOR_MS));
  }

  async addConnector(name: string, url: string): Promise<ConnectorsState> {
    const message = { t: 'connectors.addServer' as const, name, url };
    return connectorsOf(await this.#link.request(message, 'connectors.state', CONNECTOR_MS));
  }

  async setConnectorEnabled(id: string, enabled: boolean): Promise<ConnectorsState> {
    const message = { t: 'connectors.setEnabled' as const, id, enabled };
    return connectorsOf(await this.#link.request(message, 'connectors.state', CONNECTOR_MS));
  }

  async removeConnector(id: string): Promise<ConnectorsState> {
    const message = { t: 'connectors.removeServer' as const, id };
    return connectorsOf(await this.#link.request(message, 'connectors.state', CONNECTOR_MS));
  }

  /** The sidecar's state follows in `settings` (remoteAccess). */
  async remoteAccess(command: RemoteAccessCommand): Promise<void> {
    await this.#link.request({ t: command }, 'settings.saved', CONNECTOR_MS);
  }

  async shareRemoteAccess(mode: RemoteAccessMode): Promise<void> {
    await this.#link.request({ t: 'remoteAccess.share', mode }, 'settings.saved', CONNECTOR_MS);
  }
}
