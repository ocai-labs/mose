import { generateText, streamText } from 'ai';
import { describe, expect, it } from 'vitest';
import { codexBackend } from '../src/backend.ts';
import { backendBody, chatgptFetch } from '../src/fetch.ts';
import { chatgptModel } from '../src/models.ts';
import { ChatGptSession } from '../src/session.ts';
import { fakeFetch, json, MemoryStore, type Recorded, sse, tokens } from './helpers.ts';

const RESPONSES = 'https://chatgpt.com/backend-api/codex/responses';

const message = (text: string) => ({
  type: 'message',
  id: 'msg_1',
  role: 'assistant',
  status: 'completed',
  content: [{ type: 'output_text', text, annotations: [] }],
});

const finished = (text: string) => ({
  id: 'resp_1',
  created_at: 1_700_000_000,
  model: 'gpt-test',
  status: 'completed',
  output: [message(text)],
  usage: {
    input_tokens: 5,
    output_tokens: 2,
    input_tokens_details: { cached_tokens: 1 },
    output_tokens_details: { reasoning_tokens: 0 },
  },
  incomplete_details: null,
});

/** What the backend streams for an answer of `text`. */
const answer = (text: string) =>
  sse([
    { type: 'response.created', response: { id: 'resp_1', created_at: 1_700_000_000, model: 'gpt-test' } },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { type: 'message', id: 'msg_1', role: 'assistant', content: [] },
    },
    {
      type: 'response.output_text.delta',
      item_id: 'msg_1',
      output_index: 0,
      content_index: 0,
      delta: text.slice(0, 2),
    },
    { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: text.slice(2) },
    { type: 'response.output_item.done', output_index: 0, item: message(text) },
    { type: 'response.completed', response: finished(text) },
  ]);

const signedIn = (fetcher: typeof fetch, store = new MemoryStore(tokens())) =>
  new ChatGptSession({ backend: codexBackend, store, fetch: fetcher, now: () => 0 });

const bodyOf = (call: Recorded | undefined) => JSON.parse(call?.body ?? '{}') as Record<string, unknown>;

describe('backendBody', () => {
  it('stores nothing, streams, and drops the settings the backend refuses', () => {
    const body = backendBody({
      model: 'm',
      input: [
        { type: 'item_reference', id: 'rs_1' },
        { role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
      ],
      max_output_tokens: 100,
      temperature: 0.2,
      top_p: 1,
      store: true,
      reasoning: { effort: 'low' },
    });
    expect(body).toEqual({
      model: 'm',
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
      store: false,
      stream: true,
      reasoning: { effort: 'low' },
      include: ['reasoning.encrypted_content'],
    });
  });

  it('moves the leading system and developer messages into instructions', () => {
    const body = backendBody({
      instructions: 'base',
      input: [
        { role: 'system', content: 'be brief' },
        { role: 'developer', content: [{ type: 'input_text', text: 'use tools' }] },
        { role: 'user', content: 'hi' },
        { role: 'developer', content: 'later' },
      ],
    });
    expect(body.instructions).toBe('base\n\nbe brief\n\nuse tools');
    expect(body.input).toEqual([
      { role: 'user', content: 'hi' },
      { role: 'developer', content: 'later' },
    ]);
  });
});

describe('chatgptFetch', () => {
  it("sends the account's token and id in place of the placeholder key", async () => {
    const fake = fakeFetch(() => answer('Hello'));
    const fetcher = chatgptFetch(signedIn(fake.fetch));
    await fetcher(RESPONSES, {
      method: 'POST',
      headers: { authorization: 'Bearer chatgpt-account', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', input: [], stream: true }),
    });
    const headers = fake.calls[0]?.headers;
    expect(headers?.get('authorization')).toBe('Bearer access-1');
    expect(headers?.get('chatgpt-account-id')).toBe('acct-1');
    expect(headers?.get('originator')).toBe('mose');
  });

  it('reaches nothing outside the backend', async () => {
    const fake = fakeFetch(() => json(200, {}));
    const fetcher = chatgptFetch(signedIn(fake.fetch));
    await expect(fetcher('https://api.openai.com/v1/responses', { method: 'POST' })).rejects.toThrow();
    await expect(fetcher('https://chatgpt.com/backend-api/codexevil/x')).rejects.toThrow();
    expect(fake.calls).toHaveLength(0);
  });

  it('refreshes once and tries again when the backend refuses the token', async () => {
    const fake = fakeFetch(request => {
      if (request.url.startsWith('https://auth.openai.com'))
        return json(200, { access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 });
      return request.headers.get('authorization') === 'Bearer access-2' ? answer('ok') : json(401, {});
    });
    const response = await chatgptFetch(signedIn(fake.fetch))(RESPONSES, {
      method: 'POST',
      body: JSON.stringify({ input: [], stream: true }),
    });
    expect(response.status).toBe(200);
    expect(fake.calls.map(call => new URL(call.url).host)).toEqual(['chatgpt.com', 'auth.openai.com', 'chatgpt.com']);
  });

  it('says to sign in again when the refresh is refused', async () => {
    const store = new MemoryStore(tokens({ expiresAt: 0 }));
    const fake = fakeFetch(() => json(400, { error: 'invalid_grant' }));
    const response = await chatgptFetch(signedIn(fake.fetch, store))(RESPONSES, {
      method: 'POST',
      body: JSON.stringify({ input: [] }),
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      error: { message: 'The ChatGPT sign-in has ended. Sign in again in Settings → Model.', type: 'signed-out' },
    });
    expect(store.value).toBeUndefined();
  });

  it('words a usage limit with when it resets', async () => {
    const fake = fakeFetch(() =>
      json(429, { error: { type: 'usage_limit_reached', plan_type: 'plus', resets_in_seconds: 3 * 3600 } }),
    );
    const response = await chatgptFetch(signedIn(fake.fetch))(RESPONSES, {
      method: 'POST',
      body: JSON.stringify({ input: [] }),
    });
    expect(response.status).toBe(429);
    expect((await response.json()).error.message).toBe(
      "The ChatGPT plan's usage limit is reached (plus). It resets in about 3 hours; see Settings → Usage.",
    );
  });
});

describe('chatgptModel', () => {
  it('streams an answer through the AI SDK', async () => {
    const fake = fakeFetch(() => answer('Hello'));
    const result = streamText({
      model: chatgptModel(signedIn(fake.fetch), 'gpt-test'),
      system: 'be brief',
      prompt: 'hi',
      maxOutputTokens: 50,
    });
    expect(await result.text).toBe('Hello');
    const body = bodyOf(fake.calls[0]);
    expect(body).toMatchObject({ model: 'gpt-test', store: false, stream: true, instructions: 'be brief' });
    expect(body).not.toHaveProperty('max_output_tokens');
    expect(body.input).toEqual([{ role: 'user', content: [{ type: 'input_text', text: 'hi' }] }]);
    expect(body.include).toContain('reasoning.encrypted_content');
  });

  it('answers a call that wants one JSON answer from the stream', async () => {
    const fake = fakeFetch(() => answer('Hello'));
    const result = await generateText({ model: chatgptModel(signedIn(fake.fetch), 'gpt-test'), prompt: 'hi' });
    expect(result.text).toBe('Hello');
    expect(result.usage.inputTokens).toBe(5);
    expect(bodyOf(fake.calls[0]).stream).toBe(true);
  });

  it("fails a call with the backend's words when the stream ends in an error", async () => {
    const fake = fakeFetch(() =>
      sse([{ type: 'response.failed', response: { error: { code: 'server_error', message: 'Something broke' } } }]),
    );
    await expect(
      generateText({ model: chatgptModel(signedIn(fake.fetch), 'gpt-test'), prompt: 'hi', maxRetries: 0 }),
    ).rejects.toThrow(/Something broke/);
  });
});
