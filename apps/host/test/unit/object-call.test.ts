// Hidden structured calls (`llm.object`) without a real model: the generate step is a script, plus one pass through
// the AI SDK with a mock model so the schema check and usage come from the real code path.
import type { LanguageModel } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  createObjectCaller,
  type Generate,
  type GenerateRequest,
  type ObjectModel,
  type ObjectUsage,
} from '../../src/model/object.ts';

const schema = z.object({ title: z.string().min(1) });
const chatModel = { id: 'chat' } as unknown as LanguageModel;
const backgroundModel = { id: 'background' } as unknown as LanguageModel;
const chat: ObjectModel = { id: 'gpt-6.2', model: chatModel, service: 'chatgpt' };
const background: ObjectModel = { id: 'openai/gpt-5-mini', model: backgroundModel, service: 's-7f3a' };
const onChat = { use: 'chat', service: 'chatgpt', model: 'gpt-6.2' } as const;

type Step = { value: unknown } | { error: Error & { usage?: unknown } } | ((request: GenerateRequest<any>) => never);

function setup(steps: Step[], models: { chat?: ObjectModel; background?: ObjectModel } = { chat }) {
  const requests: GenerateRequest<any>[] = [];
  const logs: string[] = [];
  const usage: ObjectUsage[] = [];
  let index = 0;
  const generate = (async (request: GenerateRequest<any>) => {
    requests.push(request);
    const step = steps[index++];
    if (!step) throw new Error('script ran out');
    if (typeof step === 'function') return step(request);
    if ('error' in step) throw step.error;
    // Mirrors the real path: an answer that does not match the schema throws.
    return { value: request.schema.parse(step.value), usage: { input: 10, cached: 6, output: 3, reasoning: 1 } };
  }) as Generate;
  const caller = createObjectCaller({
    models: () => models,
    log: line => logs.push(line),
    onUsage: entry => usage.push(entry),
    generate,
  });
  return { caller, requests, logs, usage };
}

const call = { role: 'chat' as const, prompt: 'Name this topic.', schema };

describe('hidden structured call', () => {
  it('returns the value and sends the window before the prompt as the last user message', async () => {
    const { caller, requests, usage, logs } = setup([{ value: { title: 'Trip' } }]);
    const result = await caller.object({
      ...call,
      system: 'You name topics.',
      messages: [
        { role: 'user', content: 'plan a trip' },
        { role: 'assistant', content: 'sure' },
      ],
    });
    expect(result).toEqual({ value: { title: 'Trip' } });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.model).toBe(chatModel);
    expect(requests[0]!.system).toBe('You name topics.');
    expect(requests[0]!.messages).toEqual([
      { role: 'user', content: 'plan a trip' },
      { role: 'assistant', content: 'sure' },
      { role: 'user', content: 'Name this topic.' },
    ]);
    expect(usage).toEqual([{ role: 'chat', ...onChat, input: 10, cached: 6, output: 3, reasoning: 1, ok: true }]);
    expect(logs).toEqual([]);
  });

  it('retries once after an answer that does not match the schema', async () => {
    const { caller, requests, usage, logs } = setup([{ value: { title: '' } }, { value: { title: 'Trip' } }]);
    expect(await caller.object(call)).toEqual({ value: { title: 'Trip' } });
    expect(requests).toHaveLength(2);
    expect(usage.map(entry => entry.ok)).toEqual([false, true]);
    expect(logs).toEqual([]);
  });

  it('gives up after two failures with one log line and never throws', async () => {
    const failure = Object.assign(new Error('provider down'), { usage: { inputTokens: 7, outputTokens: 0 } });
    const { caller, requests, usage, logs } = setup([{ error: failure }, { error: failure }]);
    const result = await caller.object(call);
    expect(result).toEqual({ failed: true, reason: 'provider down' });
    expect(requests).toHaveLength(2);
    expect(usage).toEqual([
      { role: 'chat', ...onChat, input: 7, cached: 0, output: 0, reasoning: 0, ok: false },
      { role: 'chat', ...onChat, input: 7, cached: 0, output: 0, reasoning: 0, ok: false },
    ]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('provider down');
  });

  it('does not retry an aborted call', async () => {
    const controller = new AbortController();
    const { caller, requests, logs } = setup([
      () => {
        controller.abort();
        throw new Error('This operation was aborted');
      },
      { value: { title: 'never' } },
    ]);
    expect(await caller.object({ ...call, signal: controller.signal })).toEqual({ failed: true, reason: 'aborted' });
    expect(requests).toHaveLength(1);
    expect(logs).toEqual([]);
  });

  it('does not call the model when the signal is already aborted', async () => {
    const { caller, requests } = setup([{ value: { title: 'never' } }]);
    expect(await caller.object({ ...call, signal: AbortSignal.abort() })).toEqual({ failed: true, reason: 'aborted' });
    expect(requests).toHaveLength(0);
  });

  it('runs background calls on the background model and falls back to the chat model, counted as the model ran', async () => {
    const both = setup([{ value: { title: 'a' } }], { chat, background });
    await both.caller.object({ ...call, role: 'background' });
    expect(both.requests[0]!.model).toBe(backgroundModel);
    expect(both.usage[0]).toMatchObject({
      role: 'background',
      use: 'background',
      service: 's-7f3a',
      model: 'openai/gpt-5-mini',
    });

    // A background call on the chat model counts as chat.
    const chatOnly = setup([{ value: { title: 'a' } }], { chat });
    await chatOnly.caller.object({ ...call, role: 'background' });
    expect(chatOnly.requests[0]!.model).toBe(chatModel);
    expect(chatOnly.usage[0]).toMatchObject({ role: 'background', ...onChat });

    const chatRole = setup([{ value: { title: 'a' } }], { chat, background });
    await chatRole.caller.object(call);
    expect(chatRole.requests[0]!.model).toBe(chatModel);
    expect(chatRole.usage[0]).toMatchObject({ role: 'chat', ...onChat });
  });

  it('fails without a call when no model is configured', async () => {
    const { caller, requests } = setup([], {});
    expect(await caller.object(call)).toEqual({ failed: true, reason: 'no model' });
    expect(await caller.object({ ...call, role: 'background' })).toEqual({ failed: true, reason: 'no model' });
    expect(requests).toHaveLength(0);
  });

  it('goes through the AI SDK: a bad answer is retried and usage, cache reads included, is counted per attempt', async () => {
    const answers = ['{"title": 42}', '{"title": "Trip"}'];
    const prompts: unknown[] = [];
    const model = new MockLanguageModelV4({
      doGenerate: async options => {
        prompts.push(options.prompt);
        return {
          content: [{ type: 'text', text: answers[prompts.length - 1]! }],
          finishReason: { unified: 'stop', raw: undefined },
          usage: {
            inputTokens: { total: 20, noCache: 8, cacheRead: 12, cacheWrite: undefined },
            outputTokens: { total: 4, text: 4, reasoning: undefined },
          },
          warnings: [],
        };
      },
    });
    const usage: ObjectUsage[] = [];
    const logs: string[] = [];
    const caller = createObjectCaller({
      models: () => ({ chat: { id: 'mock', model } }),
      log: line => logs.push(line),
      onUsage: u => usage.push(u),
    });
    expect(await caller.object({ ...call, system: 'Name topics.' })).toEqual({ value: { title: 'Trip' } });
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toEqual([
      { role: 'system', content: 'Name topics.' },
      { role: 'user', content: [{ type: 'text', text: 'Name this topic.' }], providerOptions: undefined },
    ]);
    expect(usage).toEqual([
      { role: 'chat', use: 'chat', model: 'mock', input: 20, cached: 12, output: 4, reasoning: 0, ok: false },
      { role: 'chat', use: 'chat', model: 'mock', input: 20, cached: 12, output: 4, reasoning: 0, ok: true },
    ]);
    expect(logs).toEqual([]);
  });
});
