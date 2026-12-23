import { streamText } from 'ai';
import { describe, expect, it } from 'vitest';
import { codexBackend } from '../src/backend.ts';
import { chatgptModel } from '../src/models.ts';
import { chatgptTools } from '../src/search.ts';
import { ChatGptSession } from '../src/session.ts';
import { fakeFetch, MemoryStore, sse, tokens } from './helpers.ts';

const message = (text: string, annotations: unknown[]) => ({
  type: 'message',
  id: 'msg_1',
  role: 'assistant',
  status: 'completed',
  content: [{ type: 'output_text', text, annotations, logprobs: [] }],
});

const CITATION = {
  type: 'url_citation',
  url: 'https://nodejs.org/en?utm_source=openai',
  title: 'Node.js',
  start_index: 0,
  end_index: 7,
};

/** One answer that searched: a web_search_call, then text citing a page. */
const searchAnswer = () =>
  sse([
    { type: 'response.created', response: { id: 'resp_1', created_at: 1, model: 'gpt-test', service_tier: null } },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { type: 'web_search_call', id: 'ws_1', status: 'in_progress' },
    },
    {
      type: 'response.output_item.done',
      output_index: 0,
      item: { type: 'web_search_call', id: 'ws_1', status: 'completed', action: { type: 'search', query: 'node lts' } },
    },
    { type: 'response.output_item.added', output_index: 1, item: { ...message('', []), status: 'in_progress' } },
    { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 1, content_index: 0, delta: 'Node 26.' },
    {
      type: 'response.output_text.annotation.added',
      item_id: 'msg_1',
      output_index: 1,
      content_index: 0,
      annotation_index: 0,
      annotation: CITATION,
    },
    { type: 'response.output_item.done', output_index: 1, item: message('Node 26.', [CITATION]) },
    {
      type: 'response.completed',
      response: {
        id: 'resp_1',
        created_at: 1,
        model: 'gpt-test',
        service_tier: null,
        incomplete_details: null,
        usage: {
          input_tokens: 10,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens: 5,
          output_tokens_details: { reasoning_tokens: 0 },
        },
      },
    },
  ]);

describe('web search on the plan', () => {
  it('offers the hosted tool, streams the search and its cited page, and sends the search back as history', async () => {
    const fake = fakeFetch(() => searchAnswer());
    const session = new ChatGptSession({
      backend: codexBackend,
      store: new MemoryStore(tokens()),
      fetch: fake.fetch,
      now: () => 0,
    });
    const model = chatgptModel(session, 'gpt-test');
    const first = streamText({ model, prompt: 'latest node?', tools: chatgptTools() });
    const parts: { type: string; [key: string]: unknown }[] = [];
    for await (const part of first.fullStream) parts.push(part);
    expect(parts.find(part => part.type === 'tool-call')).toMatchObject({
      toolName: 'web_search',
      providerExecuted: true,
    });
    expect(parts.find(part => part.type === 'tool-result')).toMatchObject({
      toolName: 'web_search',
      output: { action: { type: 'search', query: 'node lts' } },
    });
    expect(parts.filter(part => part.type === 'source')).toEqual([
      expect.objectContaining({ sourceType: 'url', url: CITATION.url, title: 'Node.js' }),
    ]);

    const body = JSON.parse(fake.calls[0]!.body!);
    expect(body.tools).toEqual([expect.objectContaining({ type: 'web_search' })]);
    // No action.sources include: Codex asks for none, and the cited pages come as annotations.
    expect(body.include ?? []).not.toContain('web_search_call.action.sources');

    // Nothing is stored, so the next request carries the search itself, not a reference to it.
    const history = (await first.response).messages;
    const second = streamText({
      model,
      messages: [{ role: 'user', content: 'latest node?' }, ...history, { role: 'user', content: 'sure?' }],
      tools: chatgptTools(),
    });
    await second.consumeStream();
    const input = JSON.parse(fake.calls[1]!.body!).input as { type?: string }[];
    expect(input.some(item => item.type === 'item_reference')).toBe(false);
    expect(input).toContainEqual(
      expect.objectContaining({ type: 'web_search_call', id: 'ws_1', action: { type: 'search', query: 'node lts' } }),
    );
  });
});
