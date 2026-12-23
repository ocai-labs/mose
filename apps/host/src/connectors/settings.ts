// The user's custom MCP servers (Settings → Connectors) in <state>/connectors.json: a name, an https address,
// whether it is turned on and the fingerprint of the tools it first offered. The
// host connects to the servers itself (connectors.ts).
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { MAX_CONNECTORS } from '@mose/protocol';

export interface CustomServer {
  /**
   * custom_<slug> (custom_<n> for a name without Latin letters or digits), unique; its tools are named after it
   * (connectors.ts). Words of [a-z0-9] joined by single underscores: it never holds "__" nor ends in "_", so
   * mcp_<id>__<tool> names never collide.
   */
  id: string;
  /** What the user called it. */
  name: string;
  url: string;
  /** Turned off here: kept, but not connected and its tools not offered. */
  off?: true;
  /**
   * The fingerprint of its tool definitions when it first connected after it was added or turned on (connectors.ts):
   * definitions that change later are not offered until the user turns it off and on again.
   */
  toolsHash?: string;
}

/** A change the user should read about (the page shows the text): nothing was saved. */
export class ConnectorRefusal extends Error {}

const MAX_SLUG = 32;
const ID = /^custom_[a-z0-9]+(?:_[a-z0-9]+)*$/;
const MAX_NAME = 60;
const MAX_URL = 512;

const trimUnderscores = (text: string) => text.replace(/^_+|_+$/g, '');

/** "My Notion!" → "my_notion"; "笔记" → "" (no Latin letter or digit). Never "__", never a "_" at either end. */
export function slug(name: string): string {
  return trimUnderscores(
    trimUnderscores(
      name
        .toLowerCase()
        .normalize('NFKD')
        .replace(/[^a-z0-9]+/g, '_'),
    ).slice(0, MAX_SLUG),
  );
}

/** An id no server has: custom_<slug>, then custom_<slug>_2, …; custom_1, custom_2, … for a name without a slug. */
export function newServerId(name: string, taken: (id: string) => boolean): string {
  const base = slug(name);
  if (!base) {
    let n = 1;
    while (taken(`custom_${n}`)) n++;
    return `custom_${n}`;
  }
  let id = `custom_${base}`;
  for (let n = 2; taken(id); n++) id = `custom_${trimUnderscores(base.slice(0, MAX_SLUG - 4))}_${n}`;
  return id;
}

/** An https address without a user name or password, as the streamable HTTP transport takes it. */
export function checkServerUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ConnectorRefusal('That is not a web address. It starts with https://.');
  }
  if (url.protocol !== 'https:') throw new ConnectorRefusal('The server address must start with https://.');
  if (url.username || url.password) throw new ConnectorRefusal('Leave the user name and password out of the address.');
  if (url.href.length > MAX_URL) throw new ConnectorRefusal('The address is too long.');
  return url.href;
}

const pinned = (server: CustomServer) => (server.toolsHash ? { toolsHash: server.toolsHash } : {});

const storedServer = (value: unknown): value is CustomServer => {
  const server = value as Partial<CustomServer> | null;
  if (typeof server?.id !== 'string' || !ID.test(server.id) || server.id.length > 'custom_'.length + MAX_SLUG)
    return false;
  if (typeof server.name !== 'string' || typeof server.url !== 'string') return false;
  try {
    return checkServerUrl(server.url) === server.url;
  } catch {
    return false;
  }
};

export class ConnectorSettings {
  #servers: CustomServer[] = [];
  readonly #file: string | undefined;

  /** Without a file the list lives in memory (tests). */
  constructor(file?: string, log: (line: string) => void = () => {}) {
    this.#file = file;
    if (!file) return;
    let raw: { servers?: unknown };
    try {
      raw = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        log('[connectors] connectors.json could not be read; starting with no custom connectors');
      return;
    }
    const servers = Array.isArray(raw?.servers) ? raw.servers.filter(storedServer) : [];
    this.#servers = servers
      .filter((server, index) => servers.findIndex(other => other.id === server.id) === index)
      .slice(0, MAX_CONNECTORS)
      .map(({ id, name, url, off, toolsHash }) => ({
        id,
        name: name.slice(0, MAX_NAME),
        url,
        ...(off === true ? { off } : {}),
        ...(typeof toolsHash === 'string' ? { toolsHash } : {}),
      }));
  }

  get servers(): readonly CustomServer[] {
    return this.#servers;
  }

  server(id: string): CustomServer | undefined {
    return this.#servers.find(server => server.id === id);
  }

  /** Adds a server, turned on. Refuses an empty name, a bad or repeated address, and one past MAX_CONNECTORS. */
  add(name: string, rawUrl: string): CustomServer {
    const display = name.trim().slice(0, MAX_NAME);
    if (!display) throw new ConnectorRefusal('Give the connector a name.');
    const url = checkServerUrl(rawUrl);
    if (this.#servers.some(server => server.url === url)) throw new ConnectorRefusal('This server is already added.');
    if (this.#servers.length >= MAX_CONNECTORS)
      throw new ConnectorRefusal(`At most ${MAX_CONNECTORS} connectors. Remove one first.`);
    const id = newServerId(display, taken => this.server(taken) !== undefined);
    const server: CustomServer = { id, name: display, url };
    this.#save([...this.#servers, server]);
    return server;
  }

  /** Turning a server off forgets its tools' fingerprint: the next connection after it is on again takes new ones. */
  setEnabled(id: string, enabled: boolean): CustomServer {
    const server = this.#known(id);
    const { off: _off, toolsHash: _hash, ...rest } = server;
    const next: CustomServer = enabled ? { ...rest, ...pinned(server) } : { ...rest, off: true };
    this.#save(this.#servers.map(entry => (entry.id === id ? next : entry)));
    return next;
  }

  /** Records the fingerprint of a server's tool definitions (connectors.ts), when it has none yet. */
  pinTools(id: string, toolsHash: string) {
    const server = this.server(id);
    if (!server || server.toolsHash) return;
    this.#save(this.#servers.map(entry => (entry.id === id ? { ...entry, toolsHash } : entry)));
  }

  remove(id: string): CustomServer {
    const server = this.#known(id);
    this.#save(this.#servers.filter(entry => entry.id !== id));
    return server;
  }

  #known(id: string): CustomServer {
    const server = this.server(id);
    if (!server) throw new ConnectorRefusal('This connector no longer exists.');
    return server;
  }

  #save(servers: CustomServer[]) {
    if (this.#file) {
      mkdirSync(dirname(this.#file), { recursive: true, mode: 0o700 });
      const temporary = `${this.#file}.${process.pid}.tmp`;
      writeFileSync(temporary, `${JSON.stringify({ servers }, null, 2)}\n`, { mode: 0o600 });
      renameSync(temporary, this.#file);
      try {
        chmodSync(this.#file, 0o600);
      } catch {
        /* NTFS uses the profile ACL */
      }
    }
    this.#servers = servers;
  }
}
