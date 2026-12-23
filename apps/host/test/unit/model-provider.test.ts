// Settings → AI services without a model service: the services' key rules (a key never reaches a page, never goes to an
// address other than the one it was saved for, never to plain http off this computer, never to a keyless preset), the
// uses and the next turn's model after a change, speech input's service, the model lists by capability over a fake
// fetch, and each model's context window. Over the pages' socket: every answer and none carries the key. A local
// OpenAI-compatible server (LM Studio's shape) answers a streamed call: the call reaches it, with a key only when there
// is one, and its tokens are counted.
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServerMessage } from '@mose/protocol';
import { generateText, type ModelMessage, streamText } from 'ai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { contextSize } from '../../src/config.ts';
import { capabilityOf } from '../../src/model/model-lists.ts';
import { isGatewayAddress, selectModel } from '../../src/model/provider.ts';
import { Providers } from '../../src/model/providers.ts';
import { GATEWAY_BASE_URL, keyForListing, keyToSave, onThisComputer } from '../../src/model/service-rules.ts';
import { tokenUse } from '../../src/model/usage.ts';
import { Pages } from '../../src/server/pages.ts';
import type { WebSocketConnection } from '../../src/server/websocket.ts';
import { conversationsHarness } from './helpers/harness.ts';

const KEY = 'sk-test-0123456789abcdef';
const OTHER_KEY = 'sk-other-9876543210fedcba';
const dir = () => mkdtempSync(join(tmpdir(), 'mose-services-'));

/** A fake service: answers GET …/models with `ids`, recording every request's address and Authorization header. */
function service(ids: unknown[] = [{ id: 'b-model' }, { id: 'a-model' }], status = 200) {
  const calls: { url: string; auth: string | undefined; redirect: RequestRedirect | undefined }[] = [];
  const fetcher = (async (url: string, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url, auth: headers.authorization, redirect: init?.redirect });
    return new Response(JSON.stringify({ data: ids }), { status });
  }) as unknown as typeof fetch;
  return { fetcher, calls };
}

function providers(options: Partial<ConstructorParameters<typeof Providers>[0]> = {}) {
  const logs: string[] = [];
  const file = options.file ?? join(dir(), 'services.json');
  const store = new Providers({ file, log: line => logs.push(line), ...options });
  return { store, file, logs };
}

const deepseek = { preset: 'deepseek', baseUrl: 'https://api.deepseek.com/', apiKey: KEY };

describe('the key rules', () => {
  const saved = { baseUrl: 'https://api.deepseek.com', apiKey: KEY };

  it('keeps the saved key only for the saved address', () => {
    expect(keyToSave(false, saved, 'https://api.deepseek.com', undefined)).toBe(KEY);
    expect(() => keyToSave(false, saved, 'https://evil.example/v1', undefined)).toThrow(/API key/);
    expect(() => keyToSave(false, saved, 'https://api.deepseek.com.evil.example', undefined)).toThrow(/API key/);
  });

  it('gives a keyless preset no key, not even one sent', () => {
    expect(keyToSave(true, saved, 'http://host.docker.internal:1234/v1', OTHER_KEY)).toBeUndefined();
  });

  it('sends a key only to https, or plain http on this computer, and needs none on this computer', () => {
    expect(keyToSave(false, undefined, 'http://localhost:1234/v1', OTHER_KEY)).toBe(OTHER_KEY);
    expect(() => keyToSave(false, undefined, 'http://192.168.1.5:1234/v1', OTHER_KEY)).toThrow(/https/);
    expect(() => keyForListing('http://192.168.1.5:1234/v1', OTHER_KEY)).toThrow(/https/);
    expect(keyToSave(false, undefined, 'http://127.0.0.1:8000/v1', undefined)).toBeUndefined();
    expect(keyToSave(false, saved, 'http://host.docker.internal:8000/v1', undefined)).toBeUndefined();
    expect(onThisComputer('https://localhost.evil.example/v1')).toBe(false);
  });

  it('lists an address not saved yet with the key sent, else none', () => {
    expect(keyForListing('https://openrouter.ai/api/v1')).toBeUndefined();
    expect(keyForListing('https://openrouter.ai/api/v1', OTHER_KEY)).toBe(OTHER_KEY);
  });

  it('knows the AI Gateway by its host', () => {
    expect(isGatewayAddress(GATEWAY_BASE_URL)).toBe(true);
    expect(isGatewayAddress('https://ai-gateway.vercel.sh.evil.example/v1')).toBe(false);
  });
});

describe('a model on the AI Gateway', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('asks the Gateway to cache every call (Anthropic caches only marked prefixes), on the Gateway’s host only', async () => {
    const sent: { url: string; body: Record<string, unknown> }[] = [];
    vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
      sent.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) });
      return new Response(JSON.stringify({ error: { message: 'stop here', type: 'internal_server_error' } }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      });
    });
    const { model } = selectModel(
      { preset: 'gateway', baseUrl: GATEWAY_BASE_URL, apiKey: KEY },
      'anthropic/claude-sonnet-5.5',
    );
    await expect(generateText({ model, prompt: 'hi', maxRetries: 0 })).rejects.toThrow();
    expect(sent).toHaveLength(1);
    expect(new URL(sent[0]!.url).hostname).toBe('ai-gateway.vercel.sh');
    expect(sent[0]!.body.providerOptions).toEqual({ gateway: { caching: 'auto' } });
  });
});

describe('the saved services', () => {
  it('saves each service in a file (0600) and shows only the key’s last 4', () => {
    const { store, file, logs } = providers();
    expect(store.state()).toEqual({ services: [], uses: {} });
    expect(store.chat()).toBeUndefined();
    const id = store.add(deepseek);
    expect(id).toMatch(/^s-[0-9a-f]{4}$/);
    expect(store.state().services).toEqual([
      { id, preset: 'deepseek', baseUrl: 'https://api.deepseek.com', last4: 'cdef', can: ['chat'] },
    ]);
    const written = JSON.parse(readFileSync(file, 'utf8'));
    expect(written).toEqual({
      v: 1,
      services: [{ id, preset: 'deepseek', baseUrl: 'https://api.deepseek.com', apiKey: KEY }],
      uses: { chat: null, browser: null, background: null, stt: null },
    });
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    // The same preset twice is two services (the page offers it once; the host does not mind).
    const second = store.add({ ...deepseek, apiKey: OTHER_KEY });
    expect(second).not.toBe(id);
    expect(store.secrets()).toEqual([KEY, OTHER_KEY]);
    // A second host start reads it back.
    expect(new Providers({ file, log: () => {} }).state()).toEqual(store.state());
    expect(logs.join('\n')).not.toContain(KEY);
    expect(logs).toContain('[services] Added DeepSeek at api.deepseek.com');
  });

  it('switches the model for the next turn, with no restart, and tells its listeners', () => {
    const { store } = providers();
    let changes = 0;
    store.subscribe(() => changes++);
    const id = store.add(deepseek);
    store.setUse('chat', { service: id, model: 'deepseek-chat' });
    const first = store.chat();
    expect(first?.id).toBe('deepseek-chat');
    // Settings → Usage counts the model's tokens under its service.
    expect(first?.service).toBe(id);
    store.setUse('chat', { service: id, model: 'deepseek-reasoner' });
    expect(store.chat()?.id).toBe('deepseek-reasoner');
    expect(store.chat()?.model).not.toBe(first?.model);
    const local = store.add({ preset: 'lmstudio', baseUrl: 'http://host.docker.internal:1234/v1', apiKey: OTHER_KEY });
    store.setUse('chat', { service: local, model: 'qwen/qwen3-8b' });
    expect(store.chat()).toMatchObject({ id: 'qwen/qwen3-8b', service: local });
    expect(store.secrets()).toEqual([KEY]);
    expect(changes).toBe(5);
  });

  it('refuses a change that would move a saved key or that no rule allows, and keeps what was saved', () => {
    const { store } = providers();
    const id = store.add(deepseek);
    expect(() => store.update({ id, baseUrl: 'https://evil.example/v1' })).toThrow(/API key/);
    expect(() => store.update({ id, baseUrl: 'https://YOUR-RESOURCE.openai.azure.com/openai/v1' })).toThrow(/address/);
    expect(() => store.add({ preset: 'custom', baseUrl: 'https://evil.example/v1', apiKey: KEY })).toThrow(/Tick/);
    expect(() => store.add({ preset: 'groq', baseUrl: 'https://api.groq.com/openai/v1' })).toThrow(/API key/);
    expect(() => store.add({ preset: 'nope', baseUrl: 'https://a.example' })).toThrow(/Unknown/);
    expect(() => store.setUse('stt', { service: id, model: 'whisper' })).toThrow(/cannot do speech input/);
    expect(() => store.setUse('chat', { service: 'gone', model: 'x' })).toThrow(/no longer/);
    expect(() => store.setUse('chat', { service: id, model: 'has spaces' })).toThrow(/model/);
    expect(() => store.remove('gone')).toThrow(/no longer/);
    expect(store.state().services[0]?.baseUrl).toBe('https://api.deepseek.com');
    expect(store.secrets()).toEqual([KEY]);
  });

  it('keeps the key on an update that leaves the address, and needs a new one with a new address', () => {
    const { store } = providers();
    const id = store.add({ preset: 'custom', baseUrl: 'https://a.example/v1', apiKey: KEY, can: ['chat'] });
    store.update({ id, can: ['chat', 'stt'] });
    expect(store.state().services[0]).toMatchObject({ last4: 'cdef', can: ['chat', 'stt'] });
    store.update({ id, baseUrl: 'https://b.example/v1', apiKey: OTHER_KEY });
    expect(store.secrets()).toEqual([OTHER_KEY]);
    // On this computer it may go without one: the saved key stays behind at the old address.
    store.update({ id, baseUrl: 'http://localhost:9000/v1' });
    expect(store.secrets()).toEqual([]);
  });

  it('empties the uses on a removed service, or on one that no longer does what they need', () => {
    const { store } = providers();
    const custom = store.add({ preset: 'custom', baseUrl: 'https://a.example/v1', apiKey: KEY, can: ['chat', 'stt'] });
    const other = store.add(deepseek);
    store.setUse('chat', { service: other, model: 'deepseek-chat' });
    store.setUse('background', { service: custom, model: 'small' });
    store.setUse('stt', { service: custom, model: 'whisper-1' });
    store.update({ id: custom, can: ['chat'] });
    expect(Object.keys(store.state().uses)).toEqual(['chat', 'background']);
    store.remove(custom);
    expect(store.state().uses).toEqual({ chat: { service: other, model: 'deepseek-chat' } });
    expect(store.background()).toBeUndefined();
    store.remove(other);
    expect(store.chat()).toBeUndefined();
    expect(store.secrets()).toEqual([]);
  });

  it('hides every saved key from what the model and pages see, and tells pages of each change', () => {
    const { store } = providers();
    const first = store.add(deepseek);
    const hidden: string[] = [];
    const sent: ServerMessage[] = [];
    let changed = 0;
    store.share(
      { add: secret => void hidden.push(secret ?? '') },
      message => sent.push(message),
      () => changed++,
    );
    expect(hidden).toEqual([KEY]);
    store.add({ preset: 'groq', baseUrl: 'https://api.groq.com/openai/v1', apiKey: OTHER_KEY });
    expect(hidden).toContain(OTHER_KEY);
    store.remove(first);
    expect(changed).toBe(2);
    expect(sent.map(message => message.t)).toEqual(['services.state', 'services.state']);
    expect(JSON.stringify(sent)).not.toContain(OTHER_KEY);
  });

  it('saves an effort with a use and reads it back', () => {
    const { store, file } = providers();
    const id = store.add(deepseek);
    store.setUse('chat', { service: id, model: 'deepseek-chat', effort: 'high' });
    expect(JSON.parse(readFileSync(file, 'utf8')).uses.chat).toEqual({
      service: id,
      model: 'deepseek-chat',
      effort: 'high',
    });
    expect(new Providers({ file, log: () => {} }).state().uses.chat?.effort).toBe('high');
  });
});

describe('speech input', () => {
  it('is batch with its key, a key-free service on this computer, or none; no-key when it needs one', () => {
    const { store } = providers();
    expect(store.sttService()).toBeUndefined();
    const groq = store.add({ preset: 'groq', baseUrl: 'https://api.groq.com/openai/v1', apiKey: KEY });
    store.setUse('stt', { service: groq, model: 'whisper-large-v3-turbo' });
    expect(store.sttService()).toEqual({
      kind: 'batch',
      id: groq,
      baseUrl: 'https://api.groq.com/openai/v1',
      model: 'whisper-large-v3-turbo',
      apiKey: KEY,
    });
    const local = store.add({ preset: 'local-stt', baseUrl: 'http://host.docker.internal:8000/v1', apiKey: KEY });
    store.setUse('stt', { service: local, model: 'large-v3' });
    expect(store.sttService()).toEqual({
      kind: 'batch',
      id: local,
      baseUrl: 'http://host.docker.internal:8000/v1',
      model: 'large-v3',
    });
    const gateway = store.add({ preset: 'gateway', baseUrl: GATEWAY_BASE_URL, apiKey: KEY });
    store.setUse('stt', { service: gateway, model: 'openai/whisper-1' });
    expect(store.sttService()).toMatchObject({ kind: 'gateway', apiKey: KEY });
  });
});

describe('model lists', () => {
  it('reads what each model does by its type, else by its id', () => {
    expect(capabilityOf('openai/gpt-5', 'language')).toBe('chat');
    expect(capabilityOf('openai/whisper-1', 'transcription')).toBe('stt');
    expect(capabilityOf('openai/tts-1', 'speech')).toBe('tts');
    expect(capabilityOf('openai/text-embedding-3', 'embedding')).toBeUndefined();
    expect(capabilityOf('gpt-4o-transcribe', undefined)).toBe('stt');
    expect(capabilityOf('whisper-large-v3', undefined)).toBe('stt');
    expect(capabilityOf('gpt-4o-mini-tts', undefined)).toBe('tts');
    for (const id of ['text-embedding-3-small', 'omni-moderation', 'gpt-image-1', 'dall-e-3', 'gpt-realtime'])
      expect(capabilityOf(id, undefined)).toBeUndefined();
    expect(capabilityOf('gpt-4o-audio-preview', undefined)).toBeUndefined();
    expect(capabilityOf('gpt-4o-search-preview', undefined)).toBeUndefined();
    expect(capabilityOf('gpt-5', undefined)).toBe('chat');
    // A service that does one thing: everything it lists does that.
    expect(capabilityOf('large-v3', undefined, 'stt')).toBe('stt');
  });

  it('lists an address not saved yet without a key, a saved service with its own, never following a redirect', async () => {
    const { fetcher, calls } = service([{ id: 'b-model' }, { id: 'a-model' }, { id: 'a-model' }, { id: 'bad id' }]);
    const { store } = providers({ fetch: fetcher });
    const id = store.add(deepseek);
    const listed = [
      { model: 'a-model', displayName: 'a-model', can: 'chat' },
      { model: 'b-model', displayName: 'b-model', can: 'chat' },
    ];
    expect(await store.listModels({ preset: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1/' })).toEqual({
      models: listed,
    });
    expect(await store.listModels({ id })).toEqual({ models: listed });
    expect(calls).toEqual([
      { url: 'https://openrouter.ai/api/v1/models', auth: undefined, redirect: 'error' },
      { url: 'https://api.deepseek.com/models', auth: `Bearer ${KEY}`, redirect: 'error' },
    ]);
  });

  it('says why a list could not be read; a local speech service that lists none has none', async () => {
    const { store } = providers({ fetch: service([], 401).fetcher });
    expect(
      await store.listModels({ preset: 'deepseek', baseUrl: 'https://api.deepseek.com', apiKey: OTHER_KEY }),
    ).toEqual({ models: [], error: 'The service did not accept the key.' });
    expect((await store.listModels({ preset: 'custom', baseUrl: 'ftp://example.com' })).error).toMatch(/address/);
    expect((await store.listModels({ id: 'gone' })).error).toMatch(/no longer/);
    expect(await store.listModels({ preset: 'local-stt', baseUrl: 'http://host.docker.internal:8000/v1' })).toEqual({
      models: [],
    });
  });

  it('gives the Gateway’s models by type, streaming speech and reasoning efforts, and models.list the chat ones', async () => {
    const { fetcher } = service([
      { id: 'openai/gpt-5', name: 'GPT-5', description: 'A model.', type: 'language', tags: ['reasoning'] },
      { id: 'openai/gpt-4o', name: 'GPT-4o', type: 'language', tags: ['vision'] },
      { id: 'openai/gpt-4o-transcribe', name: 'Transcribe', type: 'transcription', tags: ['websocket-transcription'] },
      { id: 'openai/whisper-1', type: 'transcription' },
      { id: 'openai/tts-1', type: 'speech' },
      { id: 'openai/text-embedding-3-small', name: 'Embedding', type: 'embedding' },
    ]);
    const { store } = providers({ fetch: fetcher });
    expect(await store.models()).toEqual([]);
    const id = store.add({ preset: 'gateway', baseUrl: GATEWAY_BASE_URL, apiKey: KEY });
    expect((await store.listModels({ id })).models).toEqual([
      { model: 'openai/gpt-4o', displayName: 'GPT-4o', can: 'chat' },
      { model: 'openai/gpt-4o-transcribe', displayName: 'Transcribe', can: 'stt', streaming: true },
      {
        model: 'openai/gpt-5',
        displayName: 'GPT-5',
        description: 'A model.',
        efforts: ['low', 'medium', 'high'],
        can: 'chat',
      },
      { model: 'openai/tts-1', displayName: 'openai/tts-1', can: 'tts' },
      { model: 'openai/whisper-1', displayName: 'openai/whisper-1', can: 'stt' },
    ]);
    store.setUse('chat', { service: id, model: 'openai/gpt-5' });
    expect(await store.models()).toEqual([
      { model: 'openai/gpt-4o', displayName: 'GPT-4o' },
      { model: 'openai/gpt-5', displayName: 'GPT-5', description: 'A model.', efforts: ['low', 'medium', 'high'] },
    ]);
  });
});

describe('each model’s context window', () => {
  const fallback = { contextWindow: 128_000, contextBudget: 108_800, budgetSet: false };

  it('is the one the service lists, with 85% of it as the budget, else MOSE_CONTEXT_WINDOW', () => {
    expect(contextSize(undefined, fallback)).toEqual({ window: 128_000, budget: 108_800 });
    expect(contextSize(32_768, fallback)).toEqual({ window: 32_768, budget: 27_852 });
    // MOSE_CONTEXT_BUDGET, when given, holds for every model.
    expect(contextSize(32_768, { ...fallback, contextBudget: 20_000, budgetSet: true })).toEqual({
      window: 32_768,
      budget: 20_000,
    });
  });

  it('reads the windows of the services the uses are on, per service, when loaded and when they change', async () => {
    const lists: Record<string, unknown[]> = {
      'https://api.deepseek.com/models': [{ id: 'deepseek-chat', context_window: 64_000 }, { id: 'tiny' }],
      'https://openrouter.ai/api/v1/models': [
        { id: 'deepseek-chat', context_length: 40_960 },
        { id: 'odd', context_length: 'big' },
      ],
    };
    const fetcher = (async (url: string) =>
      new Response(JSON.stringify({ data: lists[url] ?? [] }))) as unknown as typeof fetch;
    const { store, file } = providers({ fetch: fetcher, readWindows: true });
    const id = store.add(deepseek);
    store.setUse('chat', { service: id, model: 'deepseek-chat' });
    await vi.waitFor(() => expect(store.contextWindow()).toBe(64_000));
    // Read again on load.
    const again = new Providers({ file, log: () => {}, fetch: fetcher, readWindows: true });
    await vi.waitFor(() => expect(again.contextWindow()).toBe(64_000));
    // The same model id on another service has that service's window.
    const router = store.add({ preset: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', apiKey: KEY });
    store.setUse('browser', { service: router, model: 'deepseek-chat' });
    await vi.waitFor(() => expect(store.contextWindow('browser')).toBe(40_960));
    expect(store.contextWindow()).toBe(64_000);
    store.setUse('chat', { service: id, model: 'tiny' });
    expect(store.contextWindow()).toBeUndefined();
  });

  it('learns them from a page’s list too, without reading on its own', async () => {
    const { fetcher, calls } = service([{ id: 'deepseek-chat', context_window: 64_000 }]);
    const { store } = providers({ fetch: fetcher });
    const id = store.add(deepseek);
    store.setUse('chat', { service: id, model: 'deepseek-chat' });
    expect(calls).toEqual([]);
    expect(store.contextWindow()).toBeUndefined();
    await store.models();
    expect(store.contextWindow()).toBe(64_000);
  });
});

describe('Settings → AI services over the pages socket', () => {
  function setup() {
    const { fetcher, calls } = service();
    const { store } = providers({ fetch: fetcher });
    const h = conversationsHarness([]);
    const pages = new Pages({
      conversations: h.conversations,
      agentName: () => 'Mose',
      model: () => ({}),
      holder: () => 'none',
      takeover: () => {},
      handBack: () => {},
      sessionActive: () => true,
      providers: store,
      usage: () => ({
        tokens: {
          last5h: { input: 1, cached: 0, output: 2, reasoning: 0, turns: 1 },
          today: { input: 1, cached: 0, output: 2, reasoning: 0, turns: 1 },
          last7d: { input: 1, cached: 0, output: 2, reasoning: 0, turns: 1 },
        },
      }),
      log: () => {},
    });
    const received: ServerMessage[] = [];
    const ws = {
      bufferedBytes: 0,
      onText: (_text: string) => {},
      onBinary: () => {},
      onClose: () => {},
      send: (text: string) => received.push(JSON.parse(text)),
      close() {},
    };
    pages.attach(ws as unknown as WebSocketConnection, 'session');
    ws.onText(JSON.stringify({ t: 'hello', protocol: 1 }));
    const welcome = [...received];
    received.length = 0;
    const send = (message: object) => ws.onText(JSON.stringify(message));
    return { store, send, received, calls, welcome };
  }

  it('sends services.state after welcome', () => {
    const { welcome } = setup();
    expect(welcome.filter(message => message.t === 'services.state')).toEqual([
      { t: 'services.state', services: [], uses: {} },
    ]);
  });

  it('answers each kind with its requestId, a refusal as an input error, and never with the key', async () => {
    const { send, received, calls } = setup();
    send({ t: 'services.get', requestId: 'g1' });
    send({ t: 'services.add', requestId: 'a1', ...deepseek });
    const id = (received.at(-1) as { added: string }).added;
    send({ t: 'services.update', requestId: 'u1', id, baseUrl: 'https://evil.example/v1' });
    // The schema refuses a key for plain http off this computer before the host sees it.
    send({ t: 'services.listModels', requestId: 'l0', preset: 'custom', baseUrl: 'http://10.0.0.2/v1', apiKey: KEY });
    send({ t: 'services.listModels', requestId: 'l1', id });
    send({ t: 'uses.set', requestId: 's1', use: 'chat', choice: { service: id, model: 'a-model' } });
    send({ t: 'models.list', requestId: 'm1' });
    send({ t: 'usage.get', requestId: 'n1' });
    await new Promise(resolve => setTimeout(resolve, 10));
    send({ t: 'services.remove', requestId: 'r1', id });
    // The lists answer when the service has; the others at once. In the order sent, by requestId:
    const order = ['g1', 'a1', 'u1', 'l0', 'l1', 's1', 'm1', 'n1', 'r1'];
    const sorted = [...received].sort(
      (a, b) =>
        order.indexOf((a as { requestId: string }).requestId) - order.indexOf((b as { requestId: string }).requestId),
    );
    const summary = { id, preset: 'deepseek', baseUrl: 'https://api.deepseek.com', last4: 'cdef', can: ['chat'] };
    expect(sorted).toEqual([
      { t: 'services.state', requestId: 'g1', services: [], uses: {} },
      { t: 'services.state', requestId: 'a1', services: [summary], uses: {}, added: id },
      { t: 'error', code: 'input', message: 'Enter the API key for this service.', requestId: 'u1' },
      { t: 'error', code: 'input', message: 'Unknown or malformed message.', requestId: 'l0' },
      {
        t: 'services.models',
        requestId: 'l1',
        models: [
          { model: 'a-model', displayName: 'a-model', can: 'chat' },
          { model: 'b-model', displayName: 'b-model', can: 'chat' },
        ],
      },
      { t: 'services.state', requestId: 's1', services: [summary], uses: { chat: { service: id, model: 'a-model' } } },
      {
        t: 'models.listing',
        requestId: 'm1',
        models: [
          { model: 'a-model', displayName: 'a-model' },
          { model: 'b-model', displayName: 'b-model' },
        ],
      },
      { t: 'usage', requestId: 'n1', tokens: expect.objectContaining({ last5h: expect.any(Object) }) },
      { t: 'services.state', requestId: 'r1', services: [], uses: {} },
    ]);
    expect(JSON.stringify(received)).not.toContain(KEY);
    expect(calls.map(call => call.url)).toEqual(['https://api.deepseek.com/models', 'https://api.deepseek.com/models']);
  });
});

describe('a local OpenAI-compatible service', () => {
  /** Answers POST /v1/chat/completions with a streamed "Hi" and its usage, recording each request. */
  async function localService() {
    const requests: { url: string | undefined; headers: IncomingHttpHeaders; body: Record<string, unknown> }[] = [];
    const chunk = (value: object) =>
      `data: ${JSON.stringify({ id: 'c1', created: 1, model: 'qwen3-8b', ...value })}\n\n`;
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', part => {
        body += part;
      });
      req.on('end', () => {
        requests.push({ url: req.url, headers: req.headers, body: JSON.parse(body) });
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(chunk({ choices: [{ index: 0, delta: { role: 'assistant', content: 'Hi' }, finish_reason: null }] }));
        res.write(chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }));
        res.write(
          chunk({
            choices: [],
            usage: {
              prompt_tokens: 12,
              completion_tokens: 3,
              total_tokens: 15,
              prompt_tokens_details: { cached_tokens: 4 },
            },
          }),
        );
        res.end('data: [DONE]\n\n');
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
    return { baseUrl, requests, close: () => new Promise(resolve => server.close(resolve)) };
  }

  it('sends a screenshot in a tool result to LM Studio as an image, not as JSON text', async () => {
    const local = await localService();
    try {
      const messages: ModelMessage[] = [
        { role: 'user', content: 'Look.' },
        {
          role: 'assistant',
          content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'browser_screenshot', input: {} }],
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'c1',
              toolName: 'browser_screenshot',
              output: {
                type: 'content',
                value: [
                  { type: 'text', text: 'Screenshot.' },
                  { type: 'file', data: { type: 'data', data: 'iVBORw0K' }, mediaType: 'image/png' },
                ],
              },
            },
          ],
        },
      ];
      for (const preset of ['lmstudio', 'custom'])
        await streamText({ model: selectModel({ preset, baseUrl: local.baseUrl }, 'm').model, messages }).text;
      const toolMessage = (index: number) =>
        (local.requests[index]?.body as { messages: { role: string; content: unknown }[] } | undefined)?.messages.find(
          message => message.role === 'tool',
        )?.content;
      expect(toolMessage(0)).toEqual([
        { type: 'text', text: 'Screenshot.' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0K' } },
      ]);
      expect(typeof toolMessage(1)).toBe('string');
    } finally {
      await local.close();
    }
  });

  it('runs a keyless preset with no key, a key only when saved with one, and counts the tokens', async () => {
    const local = await localService();
    try {
      const keyless = selectModel({ preset: 'lmstudio', baseUrl: local.baseUrl }, 'qwen3-8b');
      const result = streamText({ model: keyless.model, prompt: 'Say hi.' });
      expect(await result.text).toBe('Hi');
      expect(tokenUse(await result.totalUsage)).toEqual({ input: 12, cached: 4, output: 3, reasoning: 0 });
      const keyed = selectModel({ preset: 'custom', baseUrl: local.baseUrl, apiKey: KEY }, 'qwen3-8b');
      await streamText({ model: keyed.model, prompt: 'Say hi.' }).text;
      expect(local.requests.map(request => [request.url, request.headers.authorization])).toEqual([
        ['/v1/chat/completions', undefined],
        ['/v1/chat/completions', `Bearer ${KEY}`],
      ]);
      expect(local.requests[0]?.body).toMatchObject({
        model: 'qwen3-8b',
        stream: true,
        stream_options: { include_usage: true },
      });
    } finally {
      await local.close();
    }
  });

  it('asks for the saved reasoning effort on the use that has one, and for none without one', async () => {
    const local = await localService();
    try {
      const { store } = providers();
      const id = store.add({ preset: 'lmstudio', baseUrl: local.baseUrl });
      store.setUse('chat', { service: id, model: 'qwen3-8b', effort: 'low' });
      store.setUse('browser', { service: id, model: 'b' });
      await streamText({ model: store.chat()!.model, prompt: 'Say hi.' }).text;
      await streamText({ model: store.browser()!.model, prompt: 'Say hi.' }).text;
      store.setUse('chat', { service: id, model: 'qwen3-8b' });
      await streamText({ model: store.chat()!.model, prompt: 'Say hi.' }).text;
      expect(local.requests.map(request => request.body.reasoning_effort)).toEqual(['low', undefined, undefined]);
    } finally {
      await local.close();
    }
  });
});
