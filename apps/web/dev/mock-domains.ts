// The page domains on the dev mock host (mock-host.ts): each domain registers its own handlers from its own file, so
// filling one never touches another. A message no domain handles answers `unavailable`, as the real host does for
// what it has not built yet. Dev only.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ClientMessage, ClientMessageKind, ClientMessageOf } from '@mose/protocol';
import type { Client } from './mock-chat.ts';
import { chatgpt } from './mock-chatgpt.ts';
import { feed } from './mock-feed.ts';
import { goalsDomain } from './mock-goals.ts';
import { ideasDomain } from './mock-ideas.ts';
import { library } from './mock-library.ts';
import { preview } from './mock-preview.ts';
import { requests } from './mock-requests.ts';
import { search } from './mock-search.ts';
import { servicesDomain } from './mock-services.ts';
import { settings } from './mock-settings.ts';
import { systemFiles } from './mock-system-files.ts';

export interface MockDomain {
  /** Answers to the page's messages, by kind. */
  handlers: { [K in ClientMessageKind]?: (client: Client, message: ClientMessageOf<K>) => void };
  /** What a page gets after welcome (pushed state). */
  hello?(client: Client): void;
  /** An HTTP request it serves (a file's bytes); true when it answered. */
  http?(request: IncomingMessage, response: ServerResponse): boolean;
  /** The turn a chat message starts instead of the scripted one (a request card's), if it is one of its commands. */
  turn?(text: string): ((id: string, text: string) => Promise<void>) | undefined;
}

const domains: readonly MockDomain[] = [
  library,
  preview,
  systemFiles,
  search,
  settings,
  requests,
  feed,
  servicesDomain,
  chatgpt,
  goalsDomain,
  ideasDomain,
];

/** A domain's message: its handler, or `unavailable` with the requestId. */
export function domainMessage(client: Client, message: ClientMessage): void {
  for (const domain of domains) {
    const handler = domain.handlers[message.t] as ((client: Client, message: ClientMessage) => void) | undefined;
    if (handler) {
      handler(client, message);
      return;
    }
  }
  const requestId = 'requestId' in message ? message.requestId : undefined;
  client.send({
    t: 'error',
    code: 'unavailable',
    message: 'This is not connected yet.',
    ...(requestId ? { requestId } : {}),
  });
}

export function domainsHello(client: Client) {
  for (const domain of domains) domain.hello?.(client);
}

export function domainsHttp(request: IncomingMessage, response: ServerResponse): boolean {
  return domains.some(domain => domain.http?.(request, response));
}

/** The turn a domain's chat command starts, if the message is one. */
export function domainTurn(text: string): ((id: string, text: string) => Promise<void>) | undefined {
  for (const domain of domains) {
    const turn = domain.turn?.(text);
    if (turn) return turn;
  }
}
