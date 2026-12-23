// Shared fakes: unsigned JWTs with the claims OpenAI's tokens carry, a token store in memory, and a fetch that
// records requests and answers from a handler.
import type { ChatGptTokens } from '../src/auth/tokens.ts';
import type { TokenStore } from '../src/session.ts';

export const jwt = (claims: Record<string, unknown>) =>
  `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;

export const idToken = (accountId = 'acct-1', extra: Record<string, unknown> = {}) =>
  jwt({
    email: 'user@example.com',
    'https://api.openai.com/auth': { chatgpt_account_id: accountId, chatgpt_plan_type: 'plus' },
    ...extra,
  });

export const tokens = (over: Partial<ChatGptTokens> = {}): ChatGptTokens => ({
  accessToken: 'access-1',
  refreshToken: 'refresh-1',
  expiresAt: 10_000_000,
  accountId: 'acct-1',
  email: 'user@example.com',
  planType: 'plus',
  ...over,
});

export class MemoryStore implements TokenStore {
  value: ChatGptTokens | undefined;
  writes = 0;
  constructor(value?: ChatGptTokens) {
    this.value = value;
  }
  read() {
    return this.value;
  }
  write(value: ChatGptTokens | undefined) {
    this.value = value;
    this.writes++;
  }
}

export interface Recorded {
  url: string;
  method: string;
  headers: Headers;
  body: string | undefined;
}

export function fakeFetch(handler: (request: Recorded, index: number) => Response | Promise<Response>) {
  const calls: Recorded[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request: Recorded = {
      url: input instanceof Request ? input.url : String(input),
      method: (init?.method ?? 'GET').toUpperCase(),
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : undefined,
    };
    calls.push(request);
    return handler(request, calls.length - 1);
  }) as typeof fetch;
  return { fetch: fetcher, calls };
}

export const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A server-sent event stream of these events. */
export const sse = (events: Record<string, unknown>[]) =>
  new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
