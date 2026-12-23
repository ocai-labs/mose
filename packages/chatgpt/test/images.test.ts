import { describe, expect, it } from 'vitest';
import { codexBackend } from '../src/backend.ts';
import { ChatGptImageError, generateImage, imageRequestBody } from '../src/images.ts';
import { ChatGptSession } from '../src/session.ts';
import { collectResponse } from '../src/sse.ts';
import { fakeFetch, json, MemoryStore, type Recorded, sse, tokens } from './helpers.ts';

/** The first bytes of a PNG and a little more: enough for the signature check. */
const PNG = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.from('picture')]);

const imageCall = (over: Record<string, unknown> = {}) => ({
  type: 'image_generation_call',
  id: 'ig_1',
  status: 'completed',
  result: PNG.toString('base64'),
  revised_prompt: 'A red fox in snow, watercolour',
  ...over,
});

const usage = {
  input_tokens: 40,
  output_tokens: 12,
  input_tokens_details: { cached_tokens: 8 },
  output_tokens_details: { reasoning_tokens: 4 },
};

/** What the backend streams for an answer of these items; Codex's own backend sends response.completed without them. */
const answer = (items: Record<string, unknown>[], completedOutput: unknown[] = []) =>
  sse([
    { type: 'response.created', response: { id: 'resp_1' } },
    ...items.map((item, index) => ({ type: 'response.output_item.done', output_index: index, item })),
    { type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: completedOutput, usage } },
  ]);

const signedIn = (fetcher: typeof fetch) =>
  new ChatGptSession({ backend: codexBackend, store: new MemoryStore(tokens()), fetch: fetcher, now: () => 0 });

const bodyOf = (call: Recorded | undefined) => JSON.parse(call?.body ?? '{}') as Record<string, unknown>;

const failure = async (promise: Promise<unknown>) => {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(ChatGptImageError);
  return error as ChatGptImageError;
};

describe('imageRequestBody', () => {
  it('asks the chat model for one image with the image_generation tool', () => {
    expect(imageRequestBody({ prompt: 'a fox', model: 'gpt-test', size: '1536x1024', quality: 'high' })).toEqual({
      model: 'gpt-test',
      instructions: expect.stringContaining('image_generation'),
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'a fox' }] }],
      tools: [{ type: 'image_generation', output_format: 'png', size: '1536x1024', quality: 'high' }],
      tool_choice: { type: 'image_generation' },
      parallel_tool_calls: false,
      stream: true,
      store: false,
    });
  });
});

describe('generateImage', () => {
  it('returns the PNG, the revised prompt and the tokens', async () => {
    const fake = fakeFetch(() => answer([imageCall()]));
    const image = await generateImage(signedIn(fake.fetch), { prompt: 'a fox', model: 'gpt-test', size: 'auto' });
    expect(image.png.equals(PNG)).toBe(true);
    expect(image.revisedPrompt).toBe('A red fox in snow, watercolour');
    expect(image.usage).toEqual({ inputTokens: 40, cachedInputTokens: 8, outputTokens: 12, reasoningTokens: 4 });
    const call = fake.calls[0];
    expect(call?.url).toBe('https://chatgpt.com/backend-api/codex/responses');
    expect(call?.headers.get('authorization')).toBe('Bearer access-1');
    expect(bodyOf(call)).toMatchObject({ model: 'gpt-test', store: false, stream: true, tools: [{ size: 'auto' }] });
  });

  it('reads the image from response.completed when the backend puts it there', async () => {
    const fake = fakeFetch(() => answer([], [imageCall({ revised_prompt: undefined })]));
    const image = await generateImage(signedIn(fake.fetch), { prompt: 'a fox', model: 'gpt-test' });
    expect(image.png.equals(PNG)).toBe(true);
    expect(image).not.toHaveProperty('revisedPrompt');
  });

  it("counts the image model's tokens when the answer reports them", async () => {
    const fake = fakeFetch(() =>
      sse([
        { type: 'response.output_item.done', item: imageCall() },
        {
          type: 'response.completed',
          response: { output: [], usage, tool_usage: { image_gen: { input_tokens: 10, output_tokens: 1000 } } },
        },
      ]),
    );
    const image = await generateImage(signedIn(fake.fetch), { prompt: 'a fox', model: 'gpt-test' });
    expect(image.usage).toMatchObject({ inputTokens: 50, outputTokens: 1012 });
  });

  it("words a usage limit as the account's other requests do", async () => {
    const fake = fakeFetch(() =>
      json(429, { error: { type: 'usage_limit_reached', plan_type: 'plus', resets_in_seconds: 1800 } }),
    );
    const error = await failure(generateImage(signedIn(fake.fetch), { prompt: 'a fox', model: 'gpt-test' }));
    expect(error.code).toBe('usage-limit');
    expect(error.message).toMatch(/usage limit is reached \(plus\)\. It resets in about 30 minutes/);
  });

  it('words a usage limit that ends the stream', async () => {
    const fake = fakeFetch(() => sse([{ type: 'error', error: { type: 'usage_limit_reached' } }]));
    const error = await failure(generateImage(signedIn(fake.fetch), { prompt: 'a fox', model: 'gpt-test' }));
    expect(error.code).toBe('usage-limit');
  });

  it('says when the plan or model does not make images, without the backend’s words', async () => {
    const fake = fakeFetch(() =>
      json(400, {
        error: { type: 'invalid_request_error', param: 'tools', message: "Tool 'image_generation' is not supported" },
      }),
    );
    const error = await failure(generateImage(signedIn(fake.fetch), { prompt: 'a fox', model: 'gpt-test' }));
    expect(error.code).toBe('no-image-tool');
    expect(error.message).not.toContain('not supported');
  });

  it('says the content rules refused a blocked image', async () => {
    const fake = fakeFetch(() =>
      sse([{ type: 'response.failed', response: { error: { code: 'moderation_blocked', message: 'Blocked' } } }]),
    );
    const error = await failure(generateImage(signedIn(fake.fetch), { prompt: 'x', model: 'gpt-test' }));
    expect(error.code).toBe('refused');
  });

  it('says it was refused when the image call ends without a picture', async () => {
    const fake = fakeFetch(() => answer([imageCall({ status: 'failed', result: null })]));
    const error = await failure(generateImage(signedIn(fake.fetch), { prompt: 'x', model: 'gpt-test' }));
    expect(error.code).toBe('refused');
  });

  it("passes on the model's reply when it answers without an image", async () => {
    const reply = {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: "I can't help   with that." }],
    };
    const fake = fakeFetch(() => answer([reply]));
    const error = await failure(generateImage(signedIn(fake.fetch), { prompt: 'x', model: 'gpt-test' }));
    expect(error).toMatchObject({ code: 'refused', message: expect.stringContaining("“I can't help with that.”") });
  });

  it('refuses bytes that are not a PNG', async () => {
    const fake = fakeFetch(() => answer([imageCall({ result: Buffer.from('GIF89a...').toString('base64') })]));
    const error = await failure(generateImage(signedIn(fake.fetch), { prompt: 'x', model: 'gpt-test' }));
    expect(error.code).toBe('failed');
  });

  it('says to sign in again when the account is signed out', async () => {
    const fake = fakeFetch(() => answer([imageCall()]));
    const session = new ChatGptSession({ backend: codexBackend, store: new MemoryStore(), fetch: fake.fetch });
    const error = await failure(generateImage(session, { prompt: 'x', model: 'gpt-test' }));
    expect(error.code).toBe('signed-out');
    expect(fake.calls).toHaveLength(0);
  });

  it('words a network failure without its details', async () => {
    const fetcher = (async () => {
      throw new TypeError('fetch failed: getaddrinfo chatgpt.com');
    }) as typeof fetch;
    const error = await failure(generateImage(signedIn(fetcher), { prompt: 'x', model: 'gpt-test' }));
    expect(error).toMatchObject({ code: 'failed', message: 'ChatGPT could not be reached. Try again shortly.' });
  });

  it('lets a stop through as it is', async () => {
    const stop = new AbortController();
    stop.abort(new Error('stopped'));
    const fetcher = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      throw init?.signal?.reason;
    }) as typeof fetch;
    await expect(
      generateImage(signedIn(fetcher), { prompt: 'x', model: 'gpt-test', signal: stop.signal }),
    ).rejects.toThrow('stopped');
  });
});

describe('collectResponse', () => {
  it('keeps the output of response.completed when it has one', async () => {
    const message = { type: 'message', content: [] };
    const result = await collectResponse(answer([imageCall()], [message]).body);
    expect(result).toMatchObject({ ok: true, response: { output: [message] } });
  });
});
