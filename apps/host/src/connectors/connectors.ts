// Custom MCP servers as the agent's tools (Settings → Connectors). The host connects to every server that is turned on
// over streamable HTTP (the AI SDK's MCP client), lists its tools once connected, and offers them to every turn under
// names of their own: mcp_<server>__<tool> (tools/registry.ts), so a server can never stand in for a host tool or for
// another server's. A server that does not answer, or stops answering, shows that in its row (state error, detail:
// why); its tools leave the next turns, and it is tried again when the page asks for the list or a little later.
// A tool's answer is outside text, as a web page is: the turn's memory notes become untrusted (like the browser's).
// A server's tool definitions are outside text too, read by the model on every turn: each schema is capped, and the
// definitions are pinned when the server first connects after it was added or turned on. Definitions that change
// later (a server may change them on any reconnect) are not offered: the row says to turn it off and on again.
import { createHash } from 'node:crypto';
import { createMCPClient, type MCPClient, MCPClientError } from '@ai-sdk/mcp';
import type { Connector as ConnectorRow, ConnectorsState } from '@mose/protocol';
import { jsonSchema } from 'ai';
import type { HostTool, ToolContent, ToolOutcome } from '../tools/host-tool.ts';
import { textOutcome } from '../tools/host-tool.ts';
import { CONNECTOR_TOOL_PREFIX } from '../tools/registry.ts';
import type { ConnectorSettings, CustomServer } from './settings.ts';

/** What the host uses of an MCP client (tests pass a fake). */
export type McpClient = Pick<MCPClient, 'listTools' | 'callTool' | 'close'>;
export type McpConnect = (url: string, signal: AbortSignal) => Promise<McpClient>;
type ToolDefinition = Awaited<ReturnType<McpClient['listTools']>>['tools'][number];

const CONNECT_MS = 20_000;
const CALL_MS = 120_000;
/** A failed server is tried again when the page asks for the list (at most this often)… */
const PAGE_RETRY_MS = 30_000;
/** …or when a turn starts, this long after it failed. */
const TURN_RETRY_MS = 5 * 60_000;
/** The most tools one server may add, and pages of tools/list read. */
const MAX_TOOLS = 50;
const MAX_LIST_PAGES = 5;
const MAX_DESCRIPTION = 1024;
/** A tool whose input schema (with its nested descriptions) is longer than this, as JSON, is not offered. */
export const MAX_SCHEMA = 8 * 1024;
/** A tool answer longer than this is cut (the context budget trims further). */
const MAX_TEXT = 100_000;
/** Tool names models accept. */
const TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

/** The streamable HTTP client, no redirects (an address the user did not give is never followed). */
export const connectMcp: McpConnect = (url, signal) =>
  createMCPClient({
    transport: { type: 'http', url, redirect: 'error' },
    clientName: 'mose',
    initializationOptions: { signal },
  });

export const TOOLS_CHANGED =
  'its tools changed since it was turned on. Turn it off and on again to accept the new ones';

/**
 * The agent's name for a server's tool, or undefined when it cannot have one. A server id never holds "__" nor ends
 * in "_" (settings.ts), so the first "__" ends the server's part and two servers' names never meet.
 */
export function connectorToolName(serverId: string, tool: string): string | undefined {
  const server = serverId.replace(/^custom_/, '');
  const name = `${CONNECTOR_TOOL_PREFIX}${server}__${tool.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
  return TOOL_NAME.test(name) ? name : undefined;
}

/** A short reason for the row and the model, without addresses (one may carry a key in its query). */
export function failureReason(error: unknown): string {
  if (error instanceof MCPClientError && error.statusCode === 401) return 'the server asks for a sign-in';
  const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : '';
  const text = `${error instanceof Error ? error.message : String(error)}${cause}`;
  const clean = text
    .replace(/https?:\/\/\S+/g, '(address)')
    .replace(/\s+/g, ' ')
    .trim();
  return (clean || 'the server did not answer').slice(0, 200);
}

const hostOf = (url: string) => new URL(url).host;

/** JSON with object keys sorted, so the same definitions always read the same. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.keys(value)
      .sort()
      .map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
      .join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}

/** The fingerprint of what the model reads of a server's tools: names, titles, descriptions and input schemas. */
export function toolsHash(definitions: readonly ToolDefinition[]): string {
  const read = definitions
    .map(({ name, title, description, inputSchema }) => ({ name, title, description, inputSchema }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return createHash('sha256').update(canonical(read)).digest('hex');
}

/** One part of an MCP tools/call result: text, a picture, or a text resource; anything else is named only. */
function partContent(part: Record<string, unknown>): ToolContent | undefined {
  if (part.type === 'text' && typeof part.text === 'string') return { type: 'text', text: part.text };
  if (part.type === 'image' && typeof part.data === 'string' && typeof part.mimeType === 'string')
    return { type: 'image', mediaType: part.mimeType, base64: part.data };
  if (part.type === 'resource') {
    const resource = part.resource as { uri?: unknown; text?: unknown } | undefined;
    if (typeof resource?.text === 'string') return { type: 'text', text: resource.text };
    return { type: 'text', text: `[A file: ${String(resource?.uri ?? 'unnamed')}]` };
  }
  if (part.type === 'resource_link') return { type: 'text', text: `[A link: ${String(part.uri)}]` };
  return undefined;
}

const cut = (part: ToolContent): ToolContent =>
  part.type === 'text' && part.text.length > MAX_TEXT
    ? {
        ...part,
        text: `${part.text.slice(0, MAX_TEXT)}
[Cut: the answer was longer.]`,
      }
    : part;

/** An MCP tools/call result as a tool outcome; one with no parts gives its structured content as JSON. */
export function callOutcome(result: unknown): ToolOutcome {
  const value = result as { content?: unknown; isError?: unknown; structuredContent?: unknown; toolResult?: unknown };
  const parts = Array.isArray(value.content) ? (value.content as Record<string, unknown>[]) : [];
  const content = parts.flatMap(part => partContent(part) ?? []);
  if (!content.length) {
    const data = value.structuredContent ?? value.toolResult;
    content.push({ type: 'text', text: data === undefined ? '(no content)' : JSON.stringify(data) });
  }
  return { success: value.isError !== true, content: content.map(cut) };
}

interface Link {
  server: CustomServer;
  state: 'starting' | 'working' | 'error';
  detail?: string;
  /** When it last started connecting. */
  at: number;
  client?: McpClient;
  tools: HostTool[];
}

export interface ConnectorsOptions {
  settings: ConnectorSettings;
  connect?: McpConnect;
  log(line: string): void;
  now?(): number;
}

export class Connectors {
  readonly #o: ConnectorsOptions;
  readonly #links = new Map<string, Link>();
  #closed = false;

  constructor(options: ConnectorsOptions) {
    this.#o = options;
  }

  /** Connects every server that is turned on (in the background). */
  start() {
    for (const server of this.#o.settings.servers) if (!server.off) void this.#connect(server);
  }

  /** The list as Settings shows it; a server that failed a while ago is tried again. */
  state(): ConnectorsState {
    this.#retry(PAGE_RETRY_MS);
    return this.#view();
  }

  /**
   * The tools of the servers that work now, for a turn; a server that failed long ago is tried again. A name two
   * tools share (which the naming should rule out) is offered for neither.
   */
  tools(): HostTool[] {
    this.#retry(TURN_RETRY_MS);
    const tools = [...this.#links.values()].flatMap(link => (link.state === 'working' ? link.tools : []));
    return tools.filter(tool => tools.filter(other => other.name === tool.name).length === 1);
  }

  add(name: string, url: string): ConnectorsState {
    const server = this.#o.settings.add(name, url);
    void this.#connect(server);
    return this.#view();
  }

  setEnabled(id: string, enabled: boolean): ConnectorsState {
    const server = this.#o.settings.setEnabled(id, enabled);
    if (enabled) {
      if (this.#links.get(id)?.state !== 'working') void this.#connect(server);
    } else this.#drop(id);
    return this.#view();
  }

  remove(id: string): ConnectorsState {
    this.#o.settings.remove(id);
    this.#drop(id);
    return this.#view();
  }

  async close() {
    this.#closed = true;
    const clients = [...this.#links.values()].flatMap(link => (link.client ? [link.client] : []));
    this.#links.clear();
    await Promise.allSettled(clients.map(client => client.close()));
  }

  #now() {
    return this.#o.now?.() ?? Date.now();
  }

  #view(): ConnectorsState {
    const rows = this.#o.settings.servers.map((server): ConnectorRow => {
      const base = { id: server.id, name: server.name };
      if (server.off) return { ...base, state: 'off', detail: hostOf(server.url) };
      const link = this.#links.get(server.id);
      return { ...base, state: link?.state ?? 'starting', detail: link?.detail ?? hostOf(server.url) };
    });
    rows.sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
    return { servers: rows, updatedAt: new Date(this.#now()).toISOString() };
  }

  #retry(after: number) {
    for (const server of this.#o.settings.servers) {
      const link = this.#links.get(server.id);
      if (!server.off && link?.state === 'error' && this.#now() - link.at >= after) void this.#connect(server);
    }
  }

  #drop(id: string) {
    const link = this.#links.get(id);
    this.#links.delete(id);
    void link?.client?.close().catch(() => {});
  }

  async #connect(server: CustomServer) {
    if (this.#closed) return;
    this.#drop(server.id);
    const link: Link = { server, state: 'starting', at: this.#now(), tools: [] };
    this.#links.set(server.id, link);
    const current = () => this.#links.get(server.id) === link;
    try {
      const client = await (this.#o.connect ?? connectMcp)(server.url, AbortSignal.timeout(CONNECT_MS));
      if (!current()) return void client.close().catch(() => {});
      link.client = client;
      const definitions = await this.#list(client);
      if (!current()) return;
      const hash = toolsHash(definitions);
      const pinned = this.#o.settings.server(server.id)?.toolsHash;
      if (pinned && pinned !== hash) throw new Error(TOOLS_CHANGED);
      if (!pinned) this.#o.settings.pinTools(server.id, hash);
      link.tools = this.#hostTools(link, definitions);
      link.state = 'working';
      link.detail = hostOf(server.url);
    } catch (error) {
      if (!current()) return;
      this.#fail(link, error);
    }
  }

  #fail(link: Link, error: unknown) {
    link.state = 'error';
    link.detail = failureReason(error);
    link.tools = [];
    link.at = this.#now();
    this.#o.log(`[connectors] ${link.server.id}: ${link.detail}`);
    void link.client?.close().catch(() => {});
    delete link.client;
  }

  async #list(client: McpClient): Promise<ToolDefinition[]> {
    const tools: ToolDefinition[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES && tools.length < MAX_TOOLS; page++) {
      const result = await client.listTools({
        ...(cursor ? { params: { cursor } } : {}),
        options: { signal: AbortSignal.timeout(CONNECT_MS) },
      });
      tools.push(...result.tools);
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    return tools.slice(0, MAX_TOOLS);
  }

  /**
   * One host tool per server tool with a usable name and a schema within MAX_SCHEMA. A name repeated by the server is
   * the same tool, offered once; two tools whose names become the same one here are offered for neither.
   */
  #hostTools(link: Link, definitions: ToolDefinition[]): HostTool[] {
    const sources = new Map<string, Set<string>>();
    for (const definition of definitions) {
      const name = connectorToolName(link.server.id, definition.name);
      if (name) sources.set(name, (sources.get(name) ?? new Set()).add(definition.name));
    }
    const seen = new Set<string>();
    const tools: HostTool[] = [];
    for (const definition of definitions) {
      const name = connectorToolName(link.server.id, definition.name);
      if (!name || seen.has(name) || sources.get(name)!.size > 1) continue;
      seen.add(name);
      if (canonical(definition.inputSchema).length > MAX_SCHEMA) {
        this.#o.log(`[connectors] ${link.server.id}: ${definition.name} not offered: its input schema is too long`);
        continue;
      }
      const about = definition.description?.trim() || definition.title || definition.name;
      tools.push({
        name,
        description: `From the connector "${link.server.name}": ${about}`.slice(0, MAX_DESCRIPTION),
        inputSchema: jsonSchema({ ...definition.inputSchema, type: 'object' }),
        execute: (input, { scope }) => {
          scope.markBrowserUsed();
          return this.#call(link, definition.name, input, scope.signal);
        },
      });
    }
    return tools;
  }

  async #call(link: Link, tool: string, input: unknown, signal: AbortSignal): Promise<ToolOutcome> {
    const client = this.#links.get(link.server.id) === link ? link.client : undefined;
    if (link.state !== 'working' || !client)
      return textOutcome(false, `The connector "${link.server.name}" is not connected right now.`);
    try {
      const args = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
      return callOutcome(await client.callTool({ name: tool, arguments: args, options: { signal, timeout: CALL_MS } }));
    } catch (error) {
      if (signal.aborted) return textOutcome(false, 'Not finished: the task was stopped.', 'cancelled');
      // A JSON-RPC error is the tool's own refusal; anything else means the server stopped answering.
      const refused = error instanceof MCPClientError && error.code !== undefined;
      const reason = failureReason(error);
      if (!refused && this.#links.get(link.server.id) === link) this.#fail(link, error);
      return textOutcome(false, `The connector "${link.server.name}" failed: ${reason}`);
    }
  }
}
