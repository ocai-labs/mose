import { describe, expect, it } from 'vitest';
import {
  type ClientMessage,
  ClientMessageSchema,
  FEED_KINDS,
  keyAddressOk,
  LIBRARY_KINDS,
  parseServerMessage,
  REQUEST_TYPES,
  REQUESTS_KINDS,
  type RequestItem,
  SEARCH_KINDS,
  SERVICES_KINDS,
  SETTINGS_KINDS,
  type ServerMessage,
  SYSTEM_FILES_KINDS,
  WireChatItemSchema,
} from '../src/index.ts';

const roundTrip = (message: ServerMessage) =>
  expect(parseServerMessage(JSON.parse(JSON.stringify(message)))).toEqual({ ok: true, message });
const takes = (message: ClientMessage | Record<string, unknown>) => ClientMessageSchema.safeParse(message).success;

const file = {
  path: 'people/ada.md',
  format: 'markdown' as const,
  size: 120,
  modifiedAt: '2026-12-07T08:00:00.000Z',
  readOnly: false,
};

describe('the page domains', () => {
  it('lists each domain’s kinds for the host', () => {
    expect(LIBRARY_KINDS).toEqual([
      'doc.list',
      'doc.get',
      'uploads.list',
      'uploads.add',
      'uploads.rename',
      'uploads.delete',
      'asset.get',
      'asset.save',
      'office.preview',
    ]);
    expect(SYSTEM_FILES_KINDS).toEqual(['files.list', 'files.read', 'files.write', 'files.restore']);
    expect(SEARCH_KINDS).toEqual(['search.query']);
    expect(REQUESTS_KINDS).toEqual(['request.answer']);
    expect(SETTINGS_KINDS).toContain('remoteAccess.share');
    expect(FEED_KINDS).toEqual(['activity.get']);
    expect(SERVICES_KINDS).toEqual([
      'services.get',
      'services.add',
      'services.update',
      'services.remove',
      'services.listModels',
      'uses.set',
    ]);
    const all = [
      ...SERVICES_KINDS,
      ...LIBRARY_KINDS,
      ...SYSTEM_FILES_KINDS,
      ...SEARCH_KINDS,
      ...SETTINGS_KINDS,
      ...REQUESTS_KINDS,
      ...FEED_KINDS,
    ];
    expect(new Set(all).size).toBe(all.length);
  });

  it('asks with a requestId every time', () => {
    expect(takes({ t: 'doc.list', requestId: 'r1' })).toBe(true);
    expect(takes({ t: 'doc.list' })).toBe(false);
    expect(takes({ t: 'files.write', requestId: 'r1', path: 'a.md', content: 'x' })).toBe(false);
    expect(takes({ t: 'remoteAccess.turnOn', requestId: 'r1' })).toBe(true);
    expect(takes({ t: 'remoteAccess.turnOn' })).toBe(false);
  });

  it('round-trips the library’s answers', () => {
    roundTrip({
      t: 'doc.listing',
      requestId: 'r1',
      docs: [{ docId: 'documents/plan.md', title: 'plan.md', summary: 'The plan', updatedAt: 'x', size: 3 }],
    });
    roundTrip({
      t: 'uploads.listing',
      requestId: 'r2',
      uploads: [
        { path: 'uploads/a.png', name: 'a.png', kind: 'png', uploadedAt: 'x', conversation: 'main' },
        {
          path: 'uploads/letter',
          name: 'letter',
          kind: 'folder',
          uploadedAt: 'x',
          conversation: 't1',
          files: 1,
          members: [{ path: 'letter/a.tex', size: 10 }],
          deletedAt: 'y',
        },
      ],
    });
    roundTrip({ t: 'office.result', requestId: 'r3', error: { code: 'too_large', message: 'Too large' } });
    roundTrip({
      t: 'asset.result',
      requestId: 'r4',
      asset: {
        path: 'a.png',
        name: 'a.png',
        mime: 'image/png',
        size: 4,
        data: 'data:image/png;base64,AA',
        kind: 'image',
      },
    });
    expect(parseServerMessage({ t: 'asset.result', requestId: 'r5', asset: { path: 'a', kind: 'image' } }).ok).toBe(
      false,
    );
  });

  it('round-trips System Files and search', () => {
    roundTrip({ t: 'files.listing', requestId: 'r1', folders: ['people'], files: [file] });
    roundTrip({
      t: 'files.content',
      requestId: 'r2',
      saved: true,
      file: {
        ...file,
        content: '# Ada',
        truncated: false,
        version: 'v1',
        about: { purpose: 'A person', writers: ['agent', 'user'], handEdits: 'kept', readOnly: false, known: true },
        history: [{ hash: 'abc', date: 'x', message: 'Add Ada' }],
      },
    });
    roundTrip({
      t: 'search.results',
      requestId: 'r3',
      query: 'ada',
      hits: [
        { kind: 'conversation', key: 'c1', target: 'main', title: 'Main chat', snippet: 'Ada…', itemId: 'u1' },
        { kind: 'memory', key: 'm1', target: 'people/ada.md', title: 'ada.md', snippet: 'Ada' },
      ],
    });
    expect(
      parseServerMessage({
        t: 'search.results',
        requestId: 'r4',
        query: 'a',
        hits: [{ kind: 'thread', key: 'k', target: 't', title: 't', snippet: 's' }],
      }).ok,
    ).toBe(false);
  });

  it('round-trips settings, with no key or password in any answer', () => {
    roundTrip({ t: 'settings', timeZone: 'Asia/Shanghai', defaultTimeZone: 'UTC', custom: true });
    roundTrip({
      t: 'settings',
      requestId: 'r1',
      timeZone: 'UTC',
      defaultTimeZone: 'UTC',
      custom: false,
      lan: { listening: true, urls: ['http://192.168.1.2:3000'] },
      remoteAccess: { state: 'needs-login', loginUrl: 'https://login.tailscale.com/a/1' },
      browser: { search: 'custom', searchUrl: 'https://s.example/?q=%s', pending: true },
    });
    roundTrip({
      t: 'services.state',
      requestId: 'r2',
      services: [
        { id: 'chatgpt', preset: 'chatgpt', baseUrl: 'https://chatgpt.com/backend-api/codex', can: ['chat', 'stt'] },
        { id: 's-7f3a', preset: 'deepseek', baseUrl: 'https://api.deepseek.com', last4: 'abcd', can: ['chat'] },
      ],
      uses: { chat: { service: 's-7f3a', model: 'deepseek-chat', effort: 'high' } },
      added: 's-7f3a',
    });
    roundTrip({ t: 'services.state', services: [], uses: {} });
    roundTrip({
      t: 'services.models',
      requestId: 'r3',
      models: [
        { model: 'gpt-transcribe', displayName: 'gpt-transcribe', can: 'stt', streaming: true },
        { model: 'gpt-6', displayName: 'GPT-6', can: 'chat', efforts: ['low', 'high'] },
      ],
    });
    const totals = { input: 1, cached: 0, output: 2, reasoning: 0, turns: 1 };
    roundTrip({ t: 'usage', requestId: 'r4', tokens: { last5h: totals, today: totals, last7d: totals } });
    roundTrip({
      t: 'usage',
      requestId: 'r4',
      tokens: { last5h: totals, today: totals, last7d: totals },
      limits: {
        planType: 'plus',
        primary: { usedPercent: 42, windowMinutes: 300, resetsAt: 1_800_000_000 },
        secondary: { usedPercent: 7, windowMinutes: 10_080 },
        credits: { hasCredits: true, unlimited: false, balance: '12.50' },
        updatedAt: '2026-12-11T12:00:00.000Z',
      },
    });
    // By use, then by service and model; a removed service has no preset; speech input as audio and utterances.
    const none = { input: 0, cached: 0, output: 0, reasoning: 0, turns: 0 };
    const byUse = {
      chat: { ...totals, models: [{ ...totals, service: 'chatgpt', preset: 'chatgpt', model: 'gpt-6.2' }] },
      browser: { ...none, models: [] },
      background: { ...totals, models: [{ ...totals, service: 's-7f3a', model: 'openai/gpt-5-mini' }] },
      unclassified: none,
      stt: {
        ms: 4200,
        count: 2,
        models: [{ service: 'chatgpt', preset: 'chatgpt', model: 'chatgpt-dictation', ms: 4200, count: 2 }],
      },
    };
    roundTrip({
      t: 'usage',
      requestId: 'r5',
      tokens: { last5h: totals, today: totals, last7d: totals },
      byUse: { last5h: byUse, today: byUse, last7d: byUse },
    });
    expect(
      parseServerMessage({
        t: 'usage',
        requestId: 'r6',
        tokens: { last5h: totals, today: totals, last7d: totals },
        byUse: { last5h: byUse, today: byUse, last7d: { ...byUse, stt: { ms: 1 } } },
      }).ok,
    ).toBe(false);
    expect(takes({ t: 'chatgpt.signIn', requestId: 'r', method: 'device' })).toBe(true);
    expect(takes({ t: 'chatgpt.signIn', requestId: 'r', method: 'fax' })).toBe(false);
    roundTrip({
      t: 'chatgpt.state',
      signIn: {
        url: 'https://auth.openai.com/codex/device',
        listening: false,
        userCode: 'ABCD-1234',
        verifyUrl: 'https://auth.openai.com/codex/device',
      },
    });
    roundTrip({
      t: 'credentials.listing',
      requestId: 'r5',
      credentials: [{ id: 'c1', site: 'example.com', username: 'ada', createdAt: 'x', updatedAt: 'x' }],
    });
    roundTrip({
      t: 'connectors.state',
      requestId: 'r6',
      servers: [{ id: 's1', name: 'Notes', state: 'working', detail: 'notes.example' }],
      updatedAt: 'x',
    });
    expect(takes({ t: 'services.add', requestId: 'r', preset: 'nope', baseUrl: 'x' })).toBe(false);
    expect(takes({ t: 'uses.set', requestId: 'r', use: 'tts', choice: null })).toBe(false);
    expect(takes({ t: 'uses.set', requestId: 'r', use: 'stt', choice: { service: 's', model: 'm' } })).toBe(true);
    expect(takes({ t: 'settings.set', requestId: 'r', timeZone: null, browser: { homePage: null } })).toBe(true);
  });

  it('sends a service key only to https, or plain http on this computer', () => {
    const use = { t: 'services.add', requestId: 'r', preset: 'custom', can: ['chat'] };
    expect(takes({ ...use, baseUrl: 'https://api.example.com/v1', apiKey: 'sk' })).toBe(true);
    expect(takes({ ...use, baseUrl: 'http://localhost:8000/v1', apiKey: 'sk' })).toBe(true);
    expect(takes({ ...use, baseUrl: 'http://127.0.0.1:8000/v1', apiKey: 'sk' })).toBe(true);
    expect(takes({ ...use, baseUrl: 'http://api.example.com/v1', apiKey: 'sk' })).toBe(false);
    expect(takes({ ...use, baseUrl: 'not an address', apiKey: 'sk' })).toBe(false);
    // Without a key nothing secret travels (a keyless preset runs beside the host over http).
    expect(takes({ ...use, preset: 'ollama', baseUrl: 'http://host.docker.internal:11434/v1' })).toBe(true);
    const update = { t: 'services.update', requestId: 'r', id: 's1' };
    expect(takes({ ...update, apiKey: 'sk' })).toBe(false);
    expect(takes({ ...update, baseUrl: 'https://api.example.com/v1', apiKey: 'sk' })).toBe(true);
    const list = { t: 'services.listModels', requestId: 'r', preset: 'custom' };
    expect(takes({ ...list, baseUrl: 'http://api.example.com/v1', apiKey: 'sk' })).toBe(false);
    expect(takes({ ...list, baseUrl: 'http://api.example.com/v1' })).toBe(true);
    // Either a saved service or a preset and an address.
    expect(takes({ t: 'services.listModels', requestId: 'r', id: 's1' })).toBe(true);
    expect(takes({ ...list, id: 's1', baseUrl: 'https://api.example.com/v1' })).toBe(false);
    expect(takes({ t: 'services.listModels', requestId: 'r' })).toBe(false);
    expect(keyAddressOk(' https://api.example.com ')).toBe(true);
    expect(keyAddressOk('http://[::1]:1234/v1')).toBe(true);
    expect(keyAddressOk('http://192.168.1.5:1234/v1')).toBe(false);
  });

  it('adds a connector by its https address only', () => {
    const add = { t: 'connectors.addServer', requestId: 'r', name: 'Notes' };
    expect(takes({ ...add, url: 'https://notes.example/mcp' })).toBe(true);
    expect(takes({ ...add, url: 'http://notes.example/mcp' })).toBe(false);
    expect(takes({ ...add, url: 'notes.example' })).toBe(false);
    expect(takes({ ...add, url: `https://notes.example/${'a'.repeat(600)}` })).toBe(false);
  });
});

describe('request cards', () => {
  const card: RequestItem = {
    id: 'q1',
    kind: 'request',
    type: 'choice',
    at: 'x',
    where: 'any',
    status: 'pending',
    text: 'Pick a time',
    params: { questions: [{ id: 'a', question: 'When?', multiple: false, allowOther: true, options: [] }] },
  };

  it('is a chat item, and a newer type still reads as one', () => {
    expect(WireChatItemSchema.safeParse(card).success).toBe(true);
    expect(WireChatItemSchema.safeParse({ ...card, type: 'payment', params: { amount: 3 } }).success).toBe(true);
    expect(WireChatItemSchema.safeParse({ ...card, status: 'later' }).success).toBe(false);
  });

  it('reads the known types’ fields through the registry', () => {
    expect(REQUEST_TYPES.choice.params.safeParse(card.params).success).toBe(true);
    expect(REQUEST_TYPES.credential.params.safeParse({ site: 'example.com' }).success).toBe(true);
    expect(REQUEST_TYPES.credential.answer.safeParse({ action: 'save', username: 'a', password: 'b' }).success).toBe(
      true,
    );
    expect(REQUEST_TYPES.credential.result.safeParse({ action: 'decline' }).success).toBe(false);
  });

  it('answers by item, echoing the requestId', () => {
    expect(takes({ t: 'request.answer', requestId: 'r1', itemId: 'q1', answer: { answers: {} } })).toBe(true);
    expect(takes({ t: 'request.answer', requestId: 'r1', answer: {} })).toBe(false);
    roundTrip({ t: 'request.answered', requestId: 'r1', itemId: 'q1' });
  });
});
