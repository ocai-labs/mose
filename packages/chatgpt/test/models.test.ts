import { describe, expect, it } from 'vitest';
import { codexBackend } from '../src/backend.ts';
import { FALLBACK_MODELS, listModels, modelsFrom } from '../src/models.ts';
import { ChatGptSession } from '../src/session.ts';
import { fakeFetch, json, MemoryStore, tokens } from './helpers.ts';

const session = (fetcher: typeof fetch) =>
  new ChatGptSession({ backend: codexBackend, store: new MemoryStore(tokens()), fetch: fetcher, now: () => 0 });

describe('modelsFrom', () => {
  it('keeps the listed models by priority', () => {
    expect(
      modelsFrom({
        models: [
          { slug: 'b', display_name: 'B', visibility: 'list', priority: 2 },
          { slug: 'hidden', visibility: 'hide', priority: 0 },
          { slug: 'a', display_name: 'A', description: 'fast', visibility: 'list', priority: 1 },
          { slug: 'no-api', visibility: 'list', supported_in_api: false },
          { slug: 'bad id!', visibility: 'list' },
          { slug: 'a', visibility: 'list' },
        ],
      }),
    ).toEqual([
      { id: 'a', displayName: 'A', description: 'fast' },
      { id: 'b', displayName: 'B' },
    ]);
    expect(modelsFrom({})).toEqual([]);
  });

  it('keeps the reasoning efforts a model takes, and its default', () => {
    expect(
      modelsFrom({
        models: [
          {
            slug: 'a',
            display_name: 'A',
            supported_reasoning_levels: [{ effort: 'low', description: 'Fast' }, { effort: 'high' }, 'xhigh', { x: 1 }],
            default_reasoning_level: 'high',
            context_window: 272_000,
          },
          { slug: 'b', supported_reasoning_levels: 'low', default_reasoning_level: 'Not A Level' },
        ],
      }),
    ).toEqual([
      { id: 'a', displayName: 'A', efforts: ['low', 'high', 'xhigh'], defaultEffort: 'high', contextWindow: 272_000 },
      { id: 'b', displayName: 'b' },
    ]);
  });
});

describe('listModels', () => {
  it('asks for the models this client version can run', async () => {
    const fake = fakeFetch(() => json(200, { models: [{ slug: 'x', display_name: 'X', visibility: 'list' }] }));
    expect(await listModels(session(fake.fetch))).toEqual([{ id: 'x', displayName: 'X' }]);
    expect(fake.calls[0]?.url).toBe('https://chatgpt.com/backend-api/codex/models?client_version=0.174.0');
    expect(fake.calls[0]?.headers.get('authorization')).toBe('Bearer access-1');
  });

  it('falls back when the list cannot be read, and throws when signed out', async () => {
    expect(await listModels(session(fakeFetch(() => json(500, {})).fetch))).toEqual(FALLBACK_MODELS);
    expect(await listModels(session(fakeFetch(() => json(200, { models: [] })).fetch))).toEqual(FALLBACK_MODELS);
    const refused = fakeFetch(request =>
      request.url.startsWith('https://auth.openai.com') ? json(400, { error: 'invalid_grant' }) : json(401, {}),
    );
    await expect(listModels(session(refused.fetch))).rejects.toMatchObject({ code: 'expired' });
  });
});
