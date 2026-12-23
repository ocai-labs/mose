// The fetch the AI SDK's OpenAI provider is given for a ChatGPT account. It turns an ordinary Responses API request
// into one the ChatGPT backend takes:
// - Only {apiBaseUrl}/… is reached; the SDK's placeholder key is replaced by the account's access token (refreshed when
//   old, and once more when the backend says it is not valid any more) and the ChatGPT-Account-Id header.
// - The body: store false (the backend keeps nothing), stream true (it only streams), the system prompt as
//   `instructions` (as Codex and OpenCode send it), and none of the settings it refuses (max_output_tokens,
//   temperature, top_p…).
// - A call that asked for one JSON answer gets the stream read back into it (sse.ts).
// - A refusal's body is replaced by words a user can act on (errors.ts).

import { ChatGptAuthError } from './auth/tokens.ts';
import { chatgptFailure } from './errors.ts';
import type { ChatGptSession } from './session.ts';
import { collectResponse } from './sse.ts';

/** Settings the backend refuses; the SDK sends them when a caller sets them. */
const REFUSED_FIELDS = [
  'max_output_tokens',
  'max_tool_calls',
  'temperature',
  'top_p',
  'top_logprobs',
  'metadata',
  'user',
  'safety_identifier',
  'service_tier',
  'previous_response_id',
  'conversation',
  'truncation',
  'prompt_cache_retention',
] as const;

export interface ChatGptFetchOptions {
  /** Sent as `originator` and in the User-Agent. */
  originator?: string;
  now?: () => number;
}

type Json = Record<string, unknown>;

/** The text of a system or developer message item. */
function messageText(item: Json): string | undefined {
  const { content } = item;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  const parts = content.map(part => (part as Json | null)?.text).filter(text => typeof text === 'string');
  return parts.length === content.length ? parts.join('\n') : undefined;
}

/** The body the backend takes, from the one the SDK built. */
export function backendBody(body: Json): Json {
  const next: Json = { ...body, store: false, stream: true };
  for (const field of REFUSED_FIELDS) delete next[field];
  // item_reference points at stored items, and nothing is stored.
  const input = Array.isArray(body.input) ? (body.input as Json[]).filter(item => item?.type !== 'item_reference') : [];
  // The leading system and developer messages become `instructions`.
  const instructions: string[] = typeof body.instructions === 'string' && body.instructions ? [body.instructions] : [];
  let start = 0;
  for (const item of input) {
    if (item?.role !== 'system' && item?.role !== 'developer') break;
    const text = messageText(item);
    if (text === undefined) break;
    instructions.push(text);
    start++;
  }
  next.input = input.slice(start);
  if (instructions.length) next.instructions = instructions.join('\n\n');
  const include = new Set(Array.isArray(body.include) ? (body.include as unknown[]) : []);
  // Reasoning comes back encrypted, to be sent on with the next request in place of a stored id.
  if (body.reasoning !== undefined) include.add('reasoning.encrypted_content');
  if (include.size) next.include = [...include];
  else delete next.include;
  return next;
}

const jsonResponse = (status: number, body: unknown, headers?: Headers) => {
  const out = new Headers(headers);
  out.set('content-type', 'application/json');
  out.delete('content-length');
  out.delete('content-encoding');
  return new Response(JSON.stringify(body), { status, headers: out });
};

/** A refusal with the backend's body replaced by words a user can act on (when it says something known). */
async function refusal(response: Response, now: number): Promise<Response> {
  const text = await response.text().catch(() => '');
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  const failure = chatgptFailure(response.status, body, now);
  if (failure)
    return jsonResponse(response.status, { error: { message: failure.message, type: failure.code } }, response.headers);
  return new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers });
}

/** The request's headers without the SDK's placeholder key. */
function requestHeaders(input: RequestInfo | URL, init: RequestInit | undefined, originator: string): Headers {
  const headers = new Headers(input instanceof Request ? input.headers : undefined);
  for (const [name, value] of new Headers(init?.headers)) headers.set(name, value);
  headers.delete('authorization');
  headers.set('originator', originator);
  return headers;
}

/** A Responses request's body made into the backend's, and whether the caller reads a stream. */
function requestBody(url: string, init: RequestInit | undefined, headers: Headers) {
  const body = init?.body;
  const isResponses = (init?.method ?? 'GET').toUpperCase() === 'POST' && /\/responses$/.test(new URL(url).pathname);
  if (typeof body !== 'string' || !isResponses) return { body, wantsStream: true };
  const parsed = JSON.parse(body) as Json;
  headers.set('accept', 'text/event-stream');
  return { body: JSON.stringify(backendBody(parsed)), wantsStream: parsed.stream === true };
}

const failureResponse = (status: number, message: string, type: string) =>
  jsonResponse(status, { error: { message, type } });

/** The JSON answer a non-streaming call expects, read from the stream. */
async function collected(response: Response, now: number): Promise<Response> {
  const result = await collectResponse(response.body);
  if (result.ok) return jsonResponse(200, result.response, response.headers);
  const failure = chatgptFailure(400, { error: result.error }, now);
  if (failure) return failureResponse(failure.code === 'usage-limit' ? 429 : 502, failure.message, failure.code);
  const message = typeof result.error.message === 'string' ? result.error.message : 'ChatGPT did not answer.';
  return failureResponse(502, message, 'failed');
}

/** Sends once, and once more with a refreshed token when the backend no longer takes the token. */
async function sendWithRefresh(send: (force: boolean) => Promise<Response>): Promise<Response> {
  const response = await send(false);
  if (response.status !== 401) return response;
  await response.body?.cancel().catch(() => {});
  return send(true);
}

/** A fetch for createOpenAI({ baseURL: backend.apiBaseUrl, apiKey: 'chatgpt', fetch }). */
export function chatgptFetch(session: ChatGptSession, options: ChatGptFetchOptions = {}): typeof fetch {
  const now = options.now ?? Date.now;
  const originator = options.originator ?? 'mose';
  const base = session.backend.apiBaseUrl;

  return async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== base && !url.startsWith(`${base}/`) && !url.startsWith(`${base}?`))
      throw new Error(`A ChatGPT account only reaches ${base}`);
    const headers = requestHeaders(input, init, originator);
    const { body, wantsStream } = requestBody(url, init, headers);
    const send = async (force: boolean) => {
      const credentials = await session.credentials(force);
      headers.set('authorization', `Bearer ${credentials.accessToken}`);
      headers.set('chatgpt-account-id', credentials.accountId);
      return session.fetch(url, { ...init, headers, body: body ?? null, redirect: 'error' });
    };

    let response: Response;
    try {
      response = await sendWithRefresh(send);
    } catch (error) {
      if (!(error instanceof ChatGptAuthError && error.code === 'expired')) throw error;
      const failure = chatgptFailure(401, undefined, now())!;
      return failureResponse(401, failure.message, failure.code);
    }
    if (!response.ok) return refusal(response, now());
    return wantsStream ? response : collected(response, now());
  };
}
