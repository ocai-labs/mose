// The page's WebSocket to its host (/ws): hello on open, server messages checked against @mose/protocol, answers matched
// to their requests by requestId. A closed socket comes back after 2 s, each attempt asking /api/auth/status first: a
// signed-out session goes back to the sign-in page, a host that does not answer shows as unreachable and is retried.
import { type ClientMessage, PROTOCOL_VERSION, parseServerMessage, type ServerMessage } from '@mose/protocol';
import { authStatus } from '@/lib/auth.ts';
import { t } from '@/lib/i18n.ts';

export type LinkState = 'connecting' | 'open' | 'unreachable';

/** The part of WebSocket the transport uses, so tests can drive one. */
export interface SocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: unknown) => void) | null;
}

export interface TransportOptions {
  /** Opens the socket; a browser WebSocket to /ws on this origin by default. */
  openSocket?: () => SocketLike;
  /** Whether this browser is still signed in; throws when the host does not answer. /api/auth/status by default. */
  signedIn?: () => Promise<boolean>;
  /** The session ended: the page shows sign-in. */
  onSignedOut(): void;
  retryMs?: number;
  requestTimeoutMs?: number;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** Client messages answered by requestId. */
export type RequestMessage = DistributiveOmit<Extract<ClientMessage, { requestId: string }>, 'requestId'>;

/** The host's error answering a request: code is its stable reason ('input', 'unavailable', …), message its words. */
export class HostError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const OPEN = 1;
const defaultSocket = (): SocketLike =>
  new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`) as unknown as SocketLike;
const defaultSignedIn = () => authStatus().then(status => status.signedIn);

/** Decodes one frame: a known, well-formed message; undefined for anything else (a newer host's kinds included). */
export function decodeServerMessage(data: unknown): ServerMessage | undefined {
  if (typeof data !== 'string') return;
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    console.warn('Dropped a server message that is not JSON');
    return;
  }
  const parsed = parseServerMessage(value);
  if (parsed.ok) return parsed.message;
  if (!parsed.unknown)
    console.warn(`Dropped an invalid ${String((value as { t?: unknown }).t)} message`, parsed.error.issues.slice(0, 3));
}

export class Transport {
  #options: Required<Omit<TransportOptions, 'onSignedOut'>> & Pick<TransportOptions, 'onSignedOut'>;
  #socket: SocketLike | undefined;
  #link: LinkState = 'connecting';
  #stopped = true;
  #retry: ReturnType<typeof setTimeout> | undefined;
  #nextId = 0;
  #pending = new Map<string, { resolve(message: ServerMessage): void; reject(error: Error): void; timer: unknown }>();
  #linkListeners = new Set<(link: LinkState) => void>();
  #messageListeners = new Set<(message: ServerMessage) => void>();

  constructor(options: TransportOptions) {
    this.#options = {
      openSocket: defaultSocket,
      signedIn: defaultSignedIn,
      retryMs: 2000,
      requestTimeoutMs: 15_000,
      ...options,
    };
  }

  get link(): LinkState {
    return this.#link;
  }

  onLink(listener: (link: LinkState) => void): () => void {
    this.#linkListeners.add(listener);
    return () => this.#linkListeners.delete(listener);
  }

  /** Every server message that is not the answer to a request. */
  onMessage(listener: (message: ServerMessage) => void): () => void {
    this.#messageListeners.add(listener);
    return () => this.#messageListeners.delete(listener);
  }

  start() {
    if (!this.#stopped) return;
    this.#stopped = false;
    void this.#connect();
  }

  stop() {
    this.#stopped = true;
    clearTimeout(this.#retry);
    const socket = this.#socket;
    this.#socket = undefined;
    socket?.close();
    this.#failPending();
  }

  /** Sends when the socket is open; false otherwise (the message is dropped). */
  send(message: ClientMessage): boolean {
    if (this.#socket?.readyState !== OPEN || this.#link !== 'open') return false;
    this.#socket.send(JSON.stringify(message));
    return true;
  }

  /**
   * Sends with a fresh requestId and resolves with the host's answer; rejects on its error (a HostError), a timeout or
   * a close. timeoutMs: for requests that take long (an upload); the transport's own by default.
   */
  request(message: RequestMessage, timeoutMs = this.#options.requestTimeoutMs): Promise<ServerMessage> {
    const requestId = `r${++this.#nextId}`;
    return new Promise((resolve, reject) => {
      if (!this.send({ ...message, requestId } as ClientMessage)) {
        reject(new Error(t('Not connected')));
        return;
      }
      const timer = setTimeout(() => this.#settle(requestId, new Error(t('Request timed out'))), timeoutMs);
      this.#pending.set(requestId, { resolve, reject, timer });
    });
  }

  #setLink(link: LinkState) {
    if (link === this.#link) return;
    this.#link = link;
    for (const listener of this.#linkListeners) listener(link);
  }

  async #connect() {
    if (this.#stopped) return;
    let signedIn: boolean;
    try {
      signedIn = await this.#options.signedIn();
    } catch {
      if (this.#stopped) return;
      this.#setLink('unreachable');
      this.#retry = setTimeout(() => void this.#connect(), this.#options.retryMs);
      return;
    }
    if (this.#stopped) return;
    if (!signedIn) {
      this.stop();
      this.#options.onSignedOut();
      return;
    }
    this.#setLink('connecting');
    const socket = this.#options.openSocket();
    this.#socket = socket;
    socket.onopen = () => {
      if (socket !== this.#socket) return;
      this.#setLink('open');
      this.send({ t: 'hello', protocol: PROTOCOL_VERSION });
    };
    socket.onmessage = event => {
      if (socket !== this.#socket) return;
      const message = decodeServerMessage(event.data);
      if (message) this.#receive(message);
    };
    socket.onclose = () => {
      if (socket !== this.#socket) return;
      this.#socket = undefined;
      this.#failPending();
      this.#setLink('connecting');
      if (!this.#stopped) this.#retry = setTimeout(() => void this.#connect(), this.#options.retryMs);
    };
  }

  #receive(message: ServerMessage) {
    const requestId = 'requestId' in message ? message.requestId : undefined;
    if (requestId && this.#pending.has(requestId)) {
      this.#settle(requestId, message.t === 'error' ? new HostError(message.code, message.message) : message);
      return;
    }
    for (const listener of this.#messageListeners) listener(message);
  }

  #settle(requestId: string, result: ServerMessage | Error) {
    const pending = this.#pending.get(requestId);
    if (!pending) return;
    this.#pending.delete(requestId);
    clearTimeout(pending.timer as ReturnType<typeof setTimeout>);
    if (result instanceof Error) pending.reject(result);
    else pending.resolve(result);
  }

  #failPending() {
    for (const requestId of [...this.#pending.keys()]) this.#settle(requestId, new Error(t('Connection lost')));
  }
}
