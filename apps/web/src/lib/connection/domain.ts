// What the page's domains beyond the chat share (the Library, previews, System Files, search, settings, request cards,
// Activity's entry detail). Each domain has its own file here: its slice of the state, the reducer for what the host
// pushes, and the actions its pages take. They reach the host only through a DomainLink, which also handles the host's `unavailable`: a host
// that has not built a domain yet answers that, and the domain is marked so its pages show an empty state ("Not
// connected yet") rather than a failure. Marks clear when a request in the domain succeeds, and on every reconnect.
import type { ServerMessage, ServerMessageKind, ServerMessageOf } from '@mose/protocol';
import { t } from '@/lib/i18n.ts';
import { HostError, type RequestMessage } from './transport.ts';

export type Domain =
  | 'library'
  | 'preview'
  | 'systemFiles'
  | 'search'
  | 'settings'
  | 'requests'
  | 'feed'
  | 'services'
  | 'chatgpt'
  | 'goals'
  | 'ideas';

/** The error code a host answers with for a message it has not built yet. */
export const UNAVAILABLE = 'unavailable';

/** The domains the host said it has not built (since the link last opened). */
export type Unavailable = Readonly<Partial<Record<Domain, true>>>;

/** A request a domain's host side has not built: pages show their empty state for it, not a failure. */
export class UnavailableError extends HostError {
  readonly domain: Domain;
  constructor(domain: Domain, message: string) {
    super(UNAVAILABLE, message);
    this.domain = domain;
  }
}

export const isUnavailable = (error: unknown): error is UnavailableError => error instanceof UnavailableError;

/** The same marks with `domain` set or cleared; the same object when nothing changes. */
export function markUnavailable(unavailable: Unavailable, domain: Domain, value: boolean): Unavailable {
  if (Boolean(unavailable[domain]) === value) return unavailable;
  const { [domain]: _gone, ...rest } = unavailable;
  return value ? { ...rest, [domain]: true } : rest;
}

/** How a domain's actions reach the host and their slice of the page's state. */
export interface DomainLink<S> {
  /**
   * Sends with a requestId and resolves with the answer, which must be of kind `answer`. Rejects with an
   * UnavailableError (and marks the domain) when the host has not built it, a HostError for its other refusals, and
   * an Error for a timeout or a closed link.
   */
  request<K extends ServerMessageKind>(
    message: RequestMessage,
    answer: K,
    timeoutMs?: number,
  ): Promise<ServerMessageOf<K>>;
  slice(): S;
  update(change: (slice: S) => S): void;
}

/** What a DomainLink is made of: the transport's request, and the page's state with the domain's slice in it. */
export interface DomainHost<State> {
  request(message: RequestMessage, timeoutMs?: number): Promise<ServerMessage>;
  get(): State;
  set(update: (state: State) => State): void;
}

type WithUnavailable = { unavailable: Unavailable };

/** The link for one domain, whose slice is `state[domain]`. */
export function domainLink<State extends WithUnavailable & Record<D, unknown>, D extends Domain>(
  host: DomainHost<State>,
  domain: D,
): DomainLink<State[D]> {
  const mark = (value: boolean) =>
    host.set(state => {
      const unavailable = markUnavailable(state.unavailable, domain, value);
      return unavailable === state.unavailable ? state : { ...state, unavailable };
    });
  return {
    async request(message, answer, timeoutMs) {
      let reply: ServerMessage;
      try {
        reply = await host.request(message, timeoutMs);
      } catch (error) {
        if (error instanceof HostError && error.code === UNAVAILABLE) {
          mark(true);
          throw new UnavailableError(domain, error.message);
        }
        throw error;
      }
      mark(false);
      if (reply.t !== answer) throw new HostError('protocol', t('Unexpected answer from the host'));
      return reply as ServerMessageOf<typeof answer>;
    },
    slice: () => host.get()[domain],
    update: change =>
      host.set(state => {
        const next = change(state[domain]);
        return next === state[domain] ? state : { ...state, [domain]: next };
      }),
  };
}
