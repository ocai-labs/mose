// Settings → AI services: the connected services' rows, each use's picker (only the
// services and models that can do it), Add service (a preset already connected opens it instead), a service's page,
// and the services.* and uses.set messages over the connection. Fictional data only.
import type { ServiceModel, ServiceSummary } from '@mose/protocol';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AddService, addServiceGroups } from '@/components/settings/add-service.tsx';
import { AiServices, effortItems, pickGroups, serviceNote } from '@/components/settings/ai-services.tsx';
import { removeWarning, ServiceDetail, serviceUpdateOf } from '@/components/settings/service-detail.tsx';
import { AppContext } from '@/lib/connection/context.ts';
import { modelsKey, type ServicesState } from '@/lib/connection/services.ts';
import { type AppState, Session } from '@/lib/connection/session.ts';
import {
  choiceOf,
  choiceValue,
  kindLabel,
  micReady,
  modelLabel,
  presetsFor,
  serviceAddOf,
  serviceAddressOk,
  serviceFields,
  serviceKind,
  serviceLabel,
  serviceProblem,
  servicesFor,
  usesOn,
} from '@/lib/services.ts';
import { type FakeSocket, fakeTransport, settle } from './helpers.tsx';

const chatgpt: ServiceSummary = {
  id: 'chatgpt',
  preset: 'chatgpt',
  baseUrl: 'https://chatgpt.com/backend-api/codex',
  can: ['chat', 'stt'],
};
const gateway: ServiceSummary = {
  id: 's-7f3a',
  preset: 'gateway',
  baseUrl: 'https://ai-gateway.vercel.sh/v1',
  last4: '3f9a',
  can: ['chat', 'stt', 'tts'],
};
const deepseek: ServiceSummary = {
  id: 's-d1',
  preset: 'deepseek',
  baseUrl: 'https://api.deepseek.com',
  last4: 'ab12',
  can: ['chat'],
};
const localStt: ServiceSummary = {
  id: 's-91c2',
  preset: 'local-stt',
  baseUrl: 'http://host.docker.internal:8000/v1',
  can: ['stt'],
};

const state: ServicesState = {
  services: [chatgpt, gateway, deepseek, localStt],
  uses: {
    chat: { service: 'chatgpt', model: 'gpt-6.2-sol', effort: 'medium' },
    background: { service: 's-7f3a', model: 'openai/gpt-5-mini' },
    stt: { service: 'chatgpt', model: 'chatgpt-dictation' },
  },
};

const model = (id: string, can: ServiceModel['can'], extra: Partial<ServiceModel> = {}): ServiceModel => ({
  model: id,
  displayName: id,
  can,
  ...extra,
});
const lists = {
  [modelsKey(chatgpt)]: {
    models: [
      model('gpt-6.2-sol', 'chat', { displayName: 'GPT-6.2 Sol', efforts: ['low', 'medium'], defaultEffort: 'low' }),
      model('chatgpt-dictation', 'stt', { displayName: 'ChatGPT dictation' }),
    ],
  },
  [modelsKey(gateway)]: {
    models: [
      model('openai/gpt-5-mini', 'chat'),
      model('openai/whisper-1', 'stt'),
      model('openai/gpt-4o-mini-tts', 'tts'),
    ],
  },
  [modelsKey(deepseek)]: { models: [model('deepseek-chat', 'chat')] },
  [modelsKey(localStt)]: { models: [], error: '404' },
};

function render(node: ReactNode, patch: Partial<AppState> = {}) {
  const session = new Session(fakeTransport().transport);
  session.store.set(app => ({ ...app, link: 'open', ...patch }));
  return renderToStaticMarkup(<AppContext value={{ session }}>{node}</AppContext>);
}

const signedIn = { chatgpt: { state: { account: { email: 'ada@example.com', planType: 'plus' } } } };

describe('the AI services page', () => {
  it('lists each service with how it is reached, its note and what it can do, then Add service', () => {
    const html = render(<AiServices />, { services: { state, models: lists }, ...signedIn });
    expect(html).toContain('Connected services');
    expect(html).toContain('ChatGPT<span class="text-caption-1 text-muted-foreground"> · sign-in');
    expect(html).toContain('ada@example.com · Plus');
    expect(html).toContain('Vercel AI Gateway<span class="text-caption-1 text-muted-foreground"> · API key');
    expect(html).toContain('Key ••••3f9a');
    expect(html).toContain('Local speech service<span class="text-caption-1 text-muted-foreground"> · this computer');
    expect(html).toContain('http://host.docker.internal:8000/v1');
    for (const chip of ['Chat', 'Speech', 'Read aloud']) expect(html).toContain(`>${chip}</span>`);
    expect(html).toContain('Add service');
    expect(html).toContain('the agent can&#x27;t read them');
  });

  it('shows each use as "model · service", the effort the chat model takes, and Read aloud to come', () => {
    const html = render(<AiServices />, { services: { state, models: lists }, ...signedIn });
    expect(html).toContain('Uses');
    expect(html).toContain('GPT-6.2 Sol<span class="text-muted-foreground"> · ChatGPT');
    expect(html).toContain('Reasoning effort');
    expect(html).toContain('openai/gpt-5-mini<span class="text-muted-foreground"> · Vercel AI Gateway');
    expect(html).toContain('Same as chat');
    expect(html).toContain('ChatGPT dictation<span class="text-muted-foreground"> · ChatGPT');
    expect(html).toContain('>Try it<');
    expect(html).toContain('Coming soon');
    expect(html).toContain('Each list only shows the services and models that can do it.');
  });

  it('waits for the host before showing anything', () => {
    expect(render(<AiServices />)).toContain('role="status"');
  });

  it('says a signed-out ChatGPT needs a sign-in, in its row and under Chat', () => {
    const out = { ...state, services: [{ ...chatgpt, problem: 'signed-out' as const }, gateway] };
    const html = render(<AiServices />, { services: { state: out, models: lists } });
    expect(html).toContain('Not signed in: sign in again to use it.');
    expect(html).toContain('ChatGPT is signed out: sign in again to chat.');
    // No Try it on a service that cannot listen now.
    expect(html).not.toContain('>Try it<');
  });
});

describe("a use's picker", () => {
  it('offers only the services that can do the use, each with only its models that do it', () => {
    const speech = pickGroups('stt', state, lists);
    expect(speech.map(group => group.label)).toEqual(['ChatGPT', 'Vercel AI Gateway', 'Local speech service']);
    expect(speech[1]!.items.map(item => item.label)).toEqual(['openai/whisper-1']);
    // A service that lists no speech model can have one typed.
    expect(speech[2]).toMatchObject({ items: [], typed: true });
    const chat = pickGroups('chat', state, lists);
    expect(chat.map(group => group.label)).toEqual(['ChatGPT', 'Vercel AI Gateway', 'DeepSeek']);
    expect(chat.flatMap(group => group.items.map(item => item.label))).toEqual([
      'GPT-6.2 Sol',
      'openai/gpt-5-mini',
      'deepseek-chat',
    ]);
    expect(servicesFor(state.services, 'background').map(service => service.id)).not.toContain('s-91c2');
  });

  it('keeps a saved model the list lacks as a choice, and lists a signed-out service without models', () => {
    const saved = { ...state, uses: { chat: { service: 's-d1', model: 'deepseek-reasoner' } } };
    expect(pickGroups('chat', saved, lists)[2]!.items.map(item => item.value)).toEqual([
      's-d1\ndeepseek-reasoner',
      's-d1\ndeepseek-chat',
    ]);
    const out = { ...state, services: [{ ...chatgpt, problem: 'signed-out' as const }] };
    expect(pickGroups('chat', out, lists)[0]).toMatchObject({
      items: [{ value: 'chatgpt\ngpt-6.2-sol' }],
      typed: false,
    });
  });

  it('names a model and its service in one value', () => {
    expect(choiceValue({ service: 's-1', model: 'openai/whisper-1' })).toBe('s-1\nopenai/whisper-1');
    expect(choiceOf('s-1\nopenai/whisper-1')).toEqual({ service: 's-1', model: 'openai/whisper-1' });
    expect(choiceOf('same-as-chat')).toBeUndefined();
    expect(modelLabel('chatgpt-dictation')).toBe('ChatGPT dictation');
  });

  it('offers Default (the model’s own effort) and then the efforts the model takes', () => {
    expect(effortItems({ model: 'gpt', displayName: 'GPT', efforts: ['low', 'xhigh'], defaultEffort: 'low' })).toEqual([
      { value: 'default', label: 'Default (Low)' },
      { value: 'low', label: 'Low' },
      { value: 'xhigh', label: 'Extra high' },
    ]);
    expect(effortItems({ model: 'm', displayName: 'M', efforts: ['high'] })[0]!.label).toBe('Default (—)');
  });

  it('lets the microphone listen only on a speech model whose service works', () => {
    expect(micReady(state)).toBe(true);
    expect(micReady({ ...state, uses: {} })).toBe(false);
    expect(micReady({ ...state, services: [{ ...chatgpt, problem: 'signed-out' }] })).toBe(false);
    expect(micReady({ ...state, services: [] })).toBe(false);
    expect(micReady(undefined)).toBe(false);
  });
});

describe('Add service', () => {
  it('groups the presets, shows a connected one as connected so it is not added twice', () => {
    const groups = addServiceGroups(state.services);
    expect(groups.map(group => group.label)).toEqual(['Sign-in', 'API key', 'This computer · no key', 'Other']);
    const rows = groups.flatMap(group => group.rows);
    expect(rows.filter(row => row.connected).map(row => row.preset.id)).toEqual([
      'chatgpt',
      'gateway',
      'deepseek',
      'local-stt',
    ]);
    const html = render(<AddService services={state.services} onOpen={() => {}} onNew={() => {}} />);
    expect(html.match(/>Connected</g)).toHaveLength(4);
    expect(html).toContain('Azure OpenAI');
    expect(html).toContain('Ollama');
  });

  it('lists only the services that can do a use when asked from its picker', () => {
    expect(presetsFor('stt').map(preset => preset.id)).toEqual([
      'chatgpt',
      'gateway',
      'openai',
      'groq',
      'local-stt',
      'custom',
    ]);
    const html = render(<AddService services={[]} capability="stt" onOpen={() => {}} onNew={() => {}} />);
    expect(html).toContain('Only the services that can do this are listed.');
    expect(html).toContain('Groq');
    expect(html).not.toContain('DeepSeek');
    expect(html).not.toContain('Ollama');
  });

  it('fills a preset in, and sends a key only where it goes and only to https or this computer', () => {
    expect(serviceFields('groq')).toEqual({
      preset: 'groq',
      baseUrl: 'https://api.groq.com/openai/v1',
      apiKey: '',
      can: ['chat', 'stt'],
    });
    const groq = serviceFields('groq');
    expect(serviceProblem(groq)).toBe('Enter the API key for this service');
    expect(serviceAddOf({ ...groq, apiKey: ' sk-1 ' })).toEqual({
      preset: 'groq',
      baseUrl: 'https://api.groq.com/openai/v1',
      apiKey: 'sk-1',
    });
    // A keyless preset never sends one, not even one typed before.
    const ollama = { ...serviceFields('ollama'), apiKey: 'sk-typed' };
    expect(serviceProblem(ollama)).toBeUndefined();
    expect(serviceAddOf(ollama)).not.toHaveProperty('apiKey');
    expect(serviceProblem({ ...serviceFields('azure'), apiKey: 'sk' })).toBe(
      'Enter the service address, starting with https://',
    );
    // Custom: the key is optional, what it can do is not; a key goes to https or this computer only.
    const custom = { ...serviceFields('custom'), baseUrl: 'http://192.168.1.5:8000/v1' };
    expect(serviceProblem(custom)).toBe('Tick at least one thing it can do');
    expect(serviceProblem({ ...custom, can: ['stt'] })).toBeUndefined();
    expect(serviceProblem({ ...custom, can: ['stt'], apiKey: 'sk' })).toBe(
      'Enter the service address, starting with https://',
    );
    expect(serviceAddOf({ ...custom, can: ['stt'] })).toEqual({
      preset: 'custom',
      baseUrl: 'http://192.168.1.5:8000/v1',
      can: ['stt'],
    });
  });

  it('sends a key only to https, or plain http on this computer; without a key http is fine', () => {
    expect(serviceAddressOk('https://api.deepseek.com', true)).toBe(true);
    expect(serviceAddressOk('http://api.deepseek.com', true)).toBe(false);
    expect(serviceAddressOk('http://localhost:8000/v1', true)).toBe(true);
    expect(serviceAddressOk('http://[::1]:8000/v1', true)).toBe(true);
    expect(serviceAddressOk('http://192.168.1.5:8000/v1', true)).toBe(false);
    expect(serviceAddressOk('http://host.docker.internal:11434/v1', false)).toBe(true);
    expect(serviceAddressOk('https://YOUR-RESOURCE.openai.azure.com/openai/v1', true)).toBe(false);
    expect(serviceAddressOk('https://api.example.com/v 1', true)).toBe(false);
    expect(serviceAddressOk('ftp://example.com', false)).toBe(false);
  });
});

describe("a service's page", () => {
  it('names how it is reached', () => {
    expect(serviceLabel(gateway)).toBe('Vercel AI Gateway');
    expect(serviceLabel({ preset: 'gone' })).toBe('gone');
    expect(serviceKind(chatgpt)).toBe('account');
    expect(serviceKind(gateway)).toBe('key');
    expect(serviceKind(localStt)).toBe('local');
    expect(serviceKind({ ...localStt, preset: 'custom', baseUrl: 'https://speech.example.com/v1' })).toBe('other');
    expect(kindLabel('other')).toBeUndefined();
    expect(serviceNote(gateway, undefined)).toBe('Key ••••3f9a');
    expect(serviceNote(localStt, undefined)).toBe('http://host.docker.internal:8000/v1');
    expect(serviceNote({ ...chatgpt, problem: 'signed-out' }, 'ada@example.com')).toContain('sign in again');
  });

  it('lists the uses on it, and for ChatGPT what its dictation does with a recording', () => {
    expect(usesOn(state.uses, 'chatgpt')).toEqual(['chat', 'stt']);
    const html = render(<ServiceDetail service={chatgpt} state={state} lists={lists} />, signedIn);
    expect(html).toContain('Signed in');
    expect(html).toContain('ada@example.com · Plus');
    expect(html).toContain('Used for');
    expect(html).toContain('GPT-6.2 Sol');
    expect(html).toContain('Speech input');
    expect(html).toContain('ChatGPT dictation');
    expect(html).toContain('ChatGPT&#x27;s unofficial dictation endpoint');
    expect(html).toContain('30 days');
    expect(html).not.toContain('Change key');
  });

  it('offers Change key for a key service, and says when nothing uses it', () => {
    const html = render(<ServiceDetail service={deepseek} state={state} lists={lists} />);
    expect(html).toContain('Key ••••ab12');
    expect(html).toContain('Change key');
    expect(html).toContain('Nothing uses it yet.');
    expect(html).not.toContain('30 days');
  });

  it('signs ChatGPT in again on its page once it signed out', () => {
    const html = render(<ServiceDetail service={{ ...chatgpt, problem: 'signed-out' }} state={state} lists={lists} />);
    expect(html).toContain('Signed out');
    expect(html).toContain('Sign in with ChatGPT');
  });

  it('warns which uses Remove leaves empty', () => {
    expect(removeWarning(chatgpt, ['chat', 'stt'])).toEqual([
      'These will have nothing picked: Chat, Speech input.',
      'The agent stops until you pick another chat model.',
      'The microphone in the message field stops working until you pick another.',
      'This also signs out of ChatGPT.',
    ]);
    expect(removeWarning(deepseek, [])).toEqual(['Nothing uses it now.']);
  });

  it('sends a new key with its address, and an address changed without one', () => {
    const fields = { baseUrl: gateway.baseUrl, apiKey: '', can: gateway.can };
    expect(serviceUpdateOf(gateway, { ...fields, apiKey: ' sk-new ' })).toEqual({
      id: 's-7f3a',
      apiKey: 'sk-new',
      baseUrl: 'https://ai-gateway.vercel.sh/v1',
    });
    expect(serviceUpdateOf(localStt, { ...fields, baseUrl: 'http://localhost:9000/v1/' })).toEqual({
      id: 's-91c2',
      baseUrl: 'http://localhost:9000/v1',
    });
    const custom = { ...localStt, preset: 'custom' };
    expect(serviceUpdateOf(custom, { baseUrl: custom.baseUrl, apiKey: '', can: ['stt', 'chat'] })).toEqual({
      id: 's-91c2',
      can: ['stt', 'chat'],
    });
  });
});

describe('AI services over the connection', () => {
  async function connect() {
    const { transport, sockets } = fakeTransport();
    const session = new Session(transport);
    session.start();
    await settle();
    const socket = sockets[0]! as FakeSocket;
    socket.open();
    const last = () => socket.sent.at(-1) as { t: string; requestId: string };
    return { session, socket, last };
  }

  it('reads, adds, picks for a use and removes, keeping the slice in step with what the host says', async () => {
    const { session, socket, last } = await connect();
    const services = session.domains.services;
    const got = services.get();
    expect(last().t).toBe('services.get');
    socket.receive({ t: 'services.state', requestId: last().requestId, services: [chatgpt], uses: {} });
    await expect(got).resolves.toEqual({ services: [chatgpt], uses: {} });

    const added = services.add({ preset: 'deepseek', baseUrl: 'https://api.deepseek.com', apiKey: 'sk-ab12' });
    expect(last()).toMatchObject({ t: 'services.add', preset: 'deepseek', apiKey: 'sk-ab12' });
    socket.receive({
      t: 'services.state',
      requestId: last().requestId,
      services: [chatgpt, deepseek],
      uses: {},
      added: 's-d1',
    });
    await expect(added).resolves.toMatchObject({ added: 's-d1' });
    expect(session.store.get().services.state?.services).toEqual([chatgpt, deepseek]);

    const picked = services.setUse('chat', { service: 's-d1', model: 'deepseek-chat' });
    expect(last()).toMatchObject({ t: 'uses.set', use: 'chat', choice: { service: 's-d1', model: 'deepseek-chat' } });
    const uses = { chat: { service: 's-d1', model: 'deepseek-chat' } };
    socket.receive({ t: 'services.state', requestId: last().requestId, services: [chatgpt, deepseek], uses });
    await picked;
    expect(session.store.get().services.state?.uses).toEqual(uses);

    const cleared = services.setUse('browser', null);
    expect(last()).toMatchObject({ t: 'uses.set', use: 'browser', choice: null });
    socket.receive({ t: 'services.state', requestId: last().requestId, services: [chatgpt, deepseek], uses });
    await cleared;

    const removed = services.remove('s-d1');
    expect(last()).toMatchObject({ t: 'services.remove', id: 's-d1' });
    socket.receive({ t: 'services.state', requestId: last().requestId, services: [chatgpt], uses: {} });
    await removed;

    // A change made elsewhere is pushed without a requestId.
    socket.receive({ t: 'services.state', services: [], uses: {} });
    expect(session.store.get().services.state).toEqual({ services: [], uses: {} });
  });

  it("lists a saved service's models and keeps them for it; a service being added is asked for by its address", async () => {
    const { session, socket, last } = await connect();
    const services = session.domains.services;
    const listed = services.listModels({ id: 's-d1' }, deepseek);
    expect(last()).toEqual({ t: 'services.listModels', id: 's-d1', requestId: expect.any(String) });
    const models = [model('deepseek-chat', 'chat')];
    socket.receive({ t: 'services.models', requestId: last().requestId, models });
    await expect(listed).resolves.toEqual({ models });
    expect(session.store.get().services.models?.[modelsKey(deepseek)]).toEqual({ models });

    const trying = services.listModels({ preset: 'groq', baseUrl: 'https://api.groq.com/openai/v1', apiKey: 'sk' });
    expect(last()).toMatchObject({ t: 'services.listModels', preset: 'groq', apiKey: 'sk' });
    socket.receive({ t: 'services.models', requestId: last().requestId, models: [], error: '401' });
    await expect(trying).resolves.toEqual({ models: [], error: '401' });
  });

  it('marks AI services unavailable when the host has not built them', async () => {
    const { session, socket, last } = await connect();
    const got = session.domains.services.get();
    socket.receive({ t: 'error', code: 'unavailable', message: 'Not yet.', requestId: last().requestId });
    await expect(got).rejects.toThrow();
    expect(session.store.get().unavailable).toEqual({ services: true });
  });
});
