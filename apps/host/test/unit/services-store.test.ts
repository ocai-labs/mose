// <stateDir>/services.json (model/services-file.ts, model/services-migrate.ts), each in a temporary folder: what is
// read back (a service or a use that breaks a rule is dropped alone), and the one-time move from provider.json and
// voice.json (or from .env's AI Gateway) on the first start, each old file then renamed *.migrated.
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GATEWAY_BASE_URL } from '../../src/model/service-rules.ts';
import { parseServices } from '../../src/model/services-file.ts';
import { loadServices } from '../../src/model/services-migrate.ts';

const KEY = 'sk-test-0123456789abcdef';
const OTHER_KEY = 'sk-other-9876543210fedcba';
const ID = expect.stringMatching(/^s-[0-9a-f]{4}$/);

/** A temporary state folder holding `files` (name → JSON value). */
function folder(files: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mose-services-'));
  for (const [name, value] of Object.entries(files)) writeFileSync(join(dir, name), JSON.stringify(value));
  const logs: string[] = [];
  const at = (name: string) => join(dir, name);
  const load = (fallback?: Parameters<typeof loadServices>[0]['fallback']) =>
    loadServices({ file: at('services.json'), log: line => logs.push(line), ...(fallback ? { fallback } : {}) });
  const written = () => JSON.parse(readFileSync(at('services.json'), 'utf8'));
  return { dir, at, load, logs, written };
}

const gatewayEnv = { model: 'deepseek/deepseek-v4.1-flash', apiKey: KEY, backgroundModel: 'openai/gpt-5-nano' };
const deepseek = { preset: 'deepseek', baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat', apiKey: KEY };

describe('services.json read back', () => {
  it('drops a service or a use that breaks a rule, alone', () => {
    const logs: string[] = [];
    const parsed = parseServices(
      {
        v: 1,
        services: [
          { id: 's-1', preset: 'deepseek', baseUrl: 'https://api.deepseek.com', apiKey: KEY },
          // A key over plain http off this computer; a keyed service without one; an unknown preset.
          { id: 's-2', preset: 'custom', baseUrl: 'http://10.0.0.2/v1', apiKey: KEY, can: ['chat'] },
          { id: 's-3', preset: 'groq', baseUrl: 'https://api.groq.com/openai/v1' },
          { id: 's-4', preset: 'nope', baseUrl: 'https://a.example' },
          // A keyless preset keeps no key; ChatGPT only by its id, at its own address.
          { id: 's-5', preset: 'ollama', baseUrl: 'http://host.docker.internal:11434/v1', apiKey: KEY },
          { id: 'chatgpt', preset: 'chatgpt', baseUrl: 'https://elsewhere.example' },
          { id: 's-6', preset: 'chatgpt' },
          { id: 's-1', preset: 'groq', baseUrl: 'https://api.groq.com/openai/v1', apiKey: KEY },
        ],
        uses: {
          chat: { service: 's-1', model: 'deepseek-chat', effort: 'turbo' },
          browser: { service: 's-3', model: 'x' },
          background: null,
          stt: { service: 's-1', model: 'whisper' },
        },
      },
      line => logs.push(line),
    );
    expect(parsed).toEqual({
      services: [
        { id: 's-1', preset: 'deepseek', baseUrl: 'https://api.deepseek.com', apiKey: KEY },
        { id: 's-5', preset: 'ollama', baseUrl: 'http://host.docker.internal:11434/v1' },
        { id: 'chatgpt', preset: 'chatgpt', baseUrl: 'https://chatgpt.com/backend-api/codex' },
      ],
      // The effort that is none is dropped; browser's service is gone; DeepSeek cannot listen.
      uses: { chat: { service: 's-1', model: 'deepseek-chat' } },
    });
    expect(logs.join('\n')).not.toContain(KEY);
    expect(logs.filter(line => line.includes('invalid'))).toHaveLength(7);
  });

  it('is read as it is, with nothing carried over, once it exists', () => {
    const f = folder({
      'services.json': { v: 1, services: [], uses: {} },
      'provider.json': deepseek,
    });
    expect(f.load(gatewayEnv)).toEqual({ services: [], uses: {} });
    expect(existsSync(f.at('provider.json'))).toBe(true);
  });

  it('is left alone when it cannot be read', () => {
    const f = folder({ 'provider.json': deepseek });
    writeFileSync(f.at('services.json'), '{ not json');
    expect(f.load(gatewayEnv)).toEqual({ services: [], uses: {} });
    expect(readFileSync(f.at('services.json'), 'utf8')).toBe('{ not json');
    expect(existsSync(f.at('provider.json'))).toBe(true);
  });
});

describe('the first start', () => {
  it('seeds the AI Gateway from .env when there is nothing to carry over, and writes it', () => {
    const f = folder();
    const loaded = f.load(gatewayEnv);
    expect(loaded).toEqual({
      services: [{ id: ID, preset: 'gateway', baseUrl: GATEWAY_BASE_URL, apiKey: KEY }],
      uses: {
        chat: { service: loaded.services[0]?.id, model: 'deepseek/deepseek-v4.1-flash' },
        background: { service: loaded.services[0]?.id, model: 'openai/gpt-5-nano' },
      },
    });
    expect(f.written().uses).toEqual({ ...loaded.uses, browser: null, stt: null });
    // From then on it is read back, not seeded again.
    expect(f.load({ ...gatewayEnv, apiKey: OTHER_KEY })).toEqual(loaded);
  });

  it('writes nothing with no .env key and nothing to carry over, so a key added later still counts', () => {
    const f = folder();
    expect(f.load({ model: 'm' })).toEqual({ services: [], uses: {} });
    expect(existsSync(f.at('services.json'))).toBe(false);
    expect(f.load(gatewayEnv).services).toHaveLength(1);
  });

  it('carries provider.json over as a service and the chat, browser and background uses', () => {
    const f = folder({
      'provider.json': { ...deepseek, browserModel: 'deepseek-reasoner', backgroundModel: 'tiny', effort: 'high' },
    });
    const loaded = f.load(gatewayEnv);
    const id = loaded.services[0]?.id;
    expect(loaded).toEqual({
      services: [{ id: ID, preset: 'deepseek', baseUrl: 'https://api.deepseek.com', apiKey: KEY }],
      uses: {
        chat: { service: id, model: 'deepseek-chat', effort: 'high' },
        browser: { service: id, model: 'deepseek-reasoner' },
        background: { service: id, model: 'tiny' },
      },
    });
    expect(existsSync(f.at('provider.json'))).toBe(false);
    expect(JSON.parse(readFileSync(f.at('provider.json.migrated'), 'utf8'))).toMatchObject(deepseek);
    expect(f.written().services).toEqual([
      { id, preset: 'deepseek', baseUrl: 'https://api.deepseek.com', apiKey: KEY },
    ]);
  });

  it('gives a Gateway provider with no background model .env’s, and a custom one chat', () => {
    const gateway = folder({
      'provider.json': { preset: 'gateway', baseUrl: GATEWAY_BASE_URL, model: 'a/b', apiKey: KEY },
    });
    expect(gateway.load(gatewayEnv).uses.background?.model).toBe('openai/gpt-5-nano');
    const custom = folder({ 'provider.json': { ...deepseek, preset: 'custom' } });
    expect(custom.load(gatewayEnv).services[0]?.can).toEqual(['chat']);
    expect(custom.load(gatewayEnv).uses.background).toBeUndefined();
  });

  it('carries a removed provider ({}) over as no service, with no fallback to .env', () => {
    const f = folder({ 'provider.json': {} });
    expect(f.load(gatewayEnv)).toEqual({ services: [], uses: {} });
    expect(f.written()).toEqual({
      v: 1,
      services: [],
      uses: { chat: null, browser: null, background: null, stt: null },
    });
    expect(existsSync(f.at('provider.json.migrated'))).toBe(true);
  });

  it('carries a ChatGPT provider over as the chatgpt service, with no key', () => {
    const f = folder({
      'provider.json': { preset: 'chatgpt', baseUrl: 'https://chatgpt.com/backend-api/codex', model: 'gpt-6.2-sol' },
    });
    expect(f.load(gatewayEnv)).toEqual({
      services: [{ id: 'chatgpt', preset: 'chatgpt', baseUrl: 'https://chatgpt.com/backend-api/codex' }],
      uses: { chat: { service: 'chatgpt', model: 'gpt-6.2-sol' } },
    });
    expect(f.written().services).toEqual([{ id: 'chatgpt', preset: 'chatgpt' }]);
  });

  it('puts speech input that used the model provider’s key on that service, its key kept once', () => {
    const openai = { preset: 'custom', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5', apiKey: KEY };
    const f = folder({
      'provider.json': openai,
      'voice.json': {
        stt: { preset: 'openai', baseUrl: 'https://api.openai.com/v1/', model: 'whisper-1', useModelKey: true },
      },
    });
    const loaded = f.load();
    const id = loaded.services[0]?.id;
    expect(loaded).toEqual({
      services: [{ id: ID, preset: 'custom', baseUrl: 'https://api.openai.com/v1', apiKey: KEY, can: ['chat', 'stt'] }],
      uses: { chat: { service: id, model: 'gpt-5' }, stt: { service: id, model: 'whisper-1' } },
    });
    expect(existsSync(f.at('voice.json.migrated'))).toBe(true);
    expect(existsSync(f.at('provider.json.migrated'))).toBe(true);
  });

  it('merges a speech service at the model provider’s address into it, keeping the provider’s key', () => {
    const f = folder({
      'provider.json': { ...deepseek, preset: 'custom', baseUrl: 'https://api.example.com/v1' },
      'voice.json': {
        stt: { preset: 'custom', baseUrl: 'https://api.example.com/v1', model: 'whisper', apiKey: OTHER_KEY },
      },
    });
    const loaded = f.load();
    expect(loaded.services).toEqual([
      { id: ID, preset: 'custom', baseUrl: 'https://api.example.com/v1', apiKey: KEY, can: ['chat', 'stt'] },
    ]);
    expect(loaded.uses.stt).toEqual({ service: loaded.services[0]?.id, model: 'whisper' });
  });

  it('makes any other speech service one of its own, beside .env’s Gateway when there was no provider.json', () => {
    const f = folder({
      'voice.json': {
        stt: {
          preset: 'groq',
          baseUrl: 'https://api.groq.com/openai/v1',
          model: 'whisper-large-v3',
          apiKey: OTHER_KEY,
        },
      },
    });
    const loaded = f.load(gatewayEnv);
    expect(loaded.services).toEqual([
      { id: ID, preset: 'gateway', baseUrl: GATEWAY_BASE_URL, apiKey: KEY },
      { id: ID, preset: 'groq', baseUrl: 'https://api.groq.com/openai/v1', apiKey: OTHER_KEY },
    ]);
    expect(loaded.services[0]?.id).not.toBe(loaded.services[1]?.id);
    expect(loaded.uses.stt).toEqual({ service: loaded.services[1]?.id, model: 'whisper-large-v3' });
    expect(existsSync(f.at('voice.json.migrated'))).toBe(true);
  });

  it('does not carry over the old local Qwen, or a key-sharing service whose provider is gone', () => {
    const qwen = folder({
      'provider.json': deepseek,
      'voice.json': { stt: { preset: 'local-qwen', baseUrl: 'http://localhost:8000/v1', model: 'qwen3-asr' } },
    });
    const loaded = qwen.load();
    expect(loaded.services).toHaveLength(1);
    expect(loaded.uses.stt).toBeUndefined();
    expect(existsSync(qwen.at('voice.json.migrated'))).toBe(true);
    const orphan = folder({
      'provider.json': {},
      'voice.json': {
        stt: { preset: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'whisper-1', useModelKey: true },
      },
    });
    expect(orphan.load(gatewayEnv)).toEqual({ services: [], uses: {} });
  });

  it('carries over an invalid provider.json as none, and logs no key', () => {
    const f = folder({ 'provider.json': { ...deepseek, baseUrl: 'http://example.com/v1' } });
    expect(f.load(gatewayEnv)).toEqual({ services: [], uses: {} });
    expect(f.logs.join('\n')).toContain('provider.json is invalid');
    expect(f.logs.join('\n')).not.toContain(KEY);
  });
});
