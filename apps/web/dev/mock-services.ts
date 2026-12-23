// Settings → AI services on the mock host (mock-domains.ts): the services and the model each use picks, with the key
// rules of the real host (a key only to https or this computer; a saved key stays with its address). It starts as the
// design does: ChatGPT signed in (chat and dictation), a Vercel AI Gateway key (background work) and a speech service
// on this computer. services.state follows hello and is broadcast on each change; services.listModels answers a few
// models per service by what it can do. Fictional data only. Dev only.
import {
  CHATGPT_DICTATION_MODEL,
  type ClientMessageOf,
  keyAddressOk,
  type ServerMessage,
  type ServiceModel,
  type ServiceSummary,
  servicePresetOf,
  type Uses,
} from '@mose/protocol';
import { broadcast, type Client } from './mock-chat.ts';
import { chatgptSignedIn, chatgptSignOut, onChatGptChange } from './mock-chatgpt.ts';
import type { MockDomain } from './mock-domains.ts';

const CHATGPT_URL = 'https://chatgpt.com/backend-api/codex';

/** The saved services, without the sign-in state (summaries() adds ChatGPT's problem). */
let services: ServiceSummary[] = [
  { id: 'chatgpt', preset: 'chatgpt', baseUrl: CHATGPT_URL, can: ['chat', 'stt'] },
  {
    id: 's-7f3a',
    preset: 'gateway',
    baseUrl: 'https://ai-gateway.vercel.sh/v1',
    last4: '3f9a',
    can: ['chat', 'stt', 'tts'],
  },
  { id: 's-91c2', preset: 'local-stt', baseUrl: 'http://host.docker.internal:8000/v1', can: ['stt'] },
];

let uses: Uses = {
  chat: { service: 'chatgpt', model: 'gpt-6.2-sol', effort: 'medium' },
  background: { service: 's-7f3a', model: 'openai/gpt-5-mini' },
  stt: { service: 'chatgpt', model: CHATGPT_DICTATION_MODEL },
};

/** The services as pages see them: ChatGPT signed out has a problem. */
const summaries = (): ServiceSummary[] =>
  services.map(service =>
    service.preset === 'chatgpt' && !chatgptSignedIn() ? { ...service, problem: 'signed-out' } : service,
  );

const stateMessage = (requestId?: string, added?: string): ServerMessage => ({
  t: 'services.state',
  ...(requestId ? { requestId } : {}),
  services: summaries(),
  uses,
  ...(added ? { added } : {}),
});
const refuse = (client: Client, message: string, requestId: string) =>
  client.send({ t: 'error', code: 'input', message, requestId });
const normal = (baseUrl: string) => baseUrl.trim().replace(/\/+$/, '');

/** Every page hears the change; the chat model goes to chat.model as the real host does. */
function changed(client?: Client, requestId?: string, added?: string) {
  if (client && requestId) client.send(stateMessage(requestId, added));
  broadcast(stateMessage());
  broadcast({ t: 'chat.model', ...(uses.chat ? { model: uses.chat.model } : {}) });
}

/** Whether the microphone can listen (mock-voice.ts): speech input picks a service that works. */
export function sttReady(): boolean {
  const choice = uses.stt;
  return Boolean(choice && summaries().some(service => service.id === choice.service && !service.problem));
}

// ChatGPT signing in adds its service (as chatgpt.signIn does on the host); signing out leaves it, signed out.
onChatGptChange(() => {
  if (chatgptSignedIn() && !services.some(service => service.id === 'chatgpt'))
    services = [{ id: 'chatgpt', preset: 'chatgpt', baseUrl: CHATGPT_URL, can: ['chat', 'stt'] }, ...services];
  changed();
});

const model = (id: string, can: ServiceModel['can'], extra: Partial<ServiceModel> = {}): ServiceModel => ({
  model: id,
  displayName: id.split('/').at(-1)!,
  can,
  ...extra,
});
const thinking: Pick<ServiceModel, 'efforts' | 'defaultEffort'> = {
  efforts: ['low', 'medium', 'high', 'xhigh'],
  defaultEffort: 'medium',
};

/** The models each kind of service lists (by a part of its address), with what each does. */
const catalogs: [string, ServiceModel[]][] = [
  [
    'chatgpt.com',
    [
      model('gpt-6.2-sol', 'chat', { displayName: 'GPT-6.2 Sol', ...thinking }),
      model('gpt-6.2-astra', 'chat', { displayName: 'GPT-6.2 Astra', ...thinking }),
      model('gpt-5.6-luna', 'chat', { displayName: 'GPT-5.6 Luna' }),
      model(CHATGPT_DICTATION_MODEL, 'stt', { displayName: 'ChatGPT dictation' }),
    ],
  ],
  [
    'ai-gateway.vercel.sh',
    [
      model('deepseek/deepseek-v4.1-flash', 'chat', { description: 'Fast and inexpensive.' }),
      model('openai/gpt-5-mini', 'chat'),
      model('anthropic/claude-sonnet-4.5', 'chat'),
      model('moonshotai/kimi-k2', 'chat'),
      model('openai/gpt-transcribe', 'stt'),
      model('openai/gpt-4o-transcribe', 'stt'),
      model('openai/whisper-1', 'stt'),
      model('openai/gpt-4o-mini-tts', 'tts'),
    ],
  ],
  [
    'api.openai.com',
    [model('gpt-5', 'chat'), model('gpt-5-mini', 'chat'), model('gpt-transcribe', 'stt'), model('tts-1', 'tts')],
  ],
  ['groq.com', [model('llama-3.3-70b-versatile', 'chat'), model('whisper-large-v3-turbo', 'stt')]],
  ['deepseek.com', [model('deepseek-chat', 'chat'), model('deepseek-reasoner', 'chat')]],
  ['moonshot.cn', [model('kimi-k2-0905-preview', 'chat'), model('kimi-k2-turbo-preview', 'chat')]],
  ['openrouter.ai', [model('deepseek/deepseek-chat-v3.1', 'chat'), model('qwen/qwen3-coder', 'chat')]],
  [':11434', [model('qwen3:8b', 'chat'), model('llama3.2:3b', 'chat')]],
  [':8000', [model('whisper-large-v3', 'stt')]],
];
const modelsAt = (baseUrl: string) => catalogs.find(([part]) => baseUrl.includes(part))?.[1];

function add(client: Client, message: ClientMessageOf<'services.add'>) {
  const preset = servicePresetOf(message.preset);
  if (!preset || preset.id === 'chatgpt') return refuse(client, 'Sign in to ChatGPT to add it.', message.requestId);
  const baseUrl = normal(message.baseUrl);
  if (message.apiKey && !keyAddressOk(baseUrl))
    return refuse(client, 'A key goes only to an https address (http only on localhost).', message.requestId);
  if (!('keyless' in preset) && preset.id !== 'custom' && !message.apiKey)
    return refuse(client, 'This service needs an API key.', message.requestId);
  if (preset.id === 'custom' && !message.can?.length)
    return refuse(client, 'Tick at least one thing it can do.', message.requestId);
  const id = `s-${Math.random().toString(16).slice(2, 6)}`;
  setTimeout(() => {
    services = [
      ...services,
      {
        id,
        preset: preset.id,
        baseUrl,
        ...(message.apiKey ? { last4: message.apiKey.slice(-4) } : {}),
        can: preset.id === 'custom' ? [...(message.can ?? [])] : [...preset.can],
      },
    ];
    changed(client, message.requestId, id);
  }, 500);
}

function update(client: Client, message: ClientMessageOf<'services.update'>) {
  const service = services.find(item => item.id === message.id);
  if (!service) return refuse(client, 'This service is no longer there.', message.requestId);
  const baseUrl = message.baseUrl === undefined ? service.baseUrl : normal(message.baseUrl);
  // A saved key stays with the address it was saved for.
  const last4 = message.apiKey ? message.apiKey.slice(-4) : baseUrl === service.baseUrl ? service.last4 : undefined;
  const { last4: _old, ...rest } = service;
  services = services.map(item =>
    item.id === service.id
      ? { ...rest, baseUrl, ...(last4 ? { last4 } : {}), ...(message.can ? { can: [...message.can] } : {}) }
      : item,
  );
  setTimeout(() => changed(client, message.requestId), 400);
}

/** Removing ChatGPT also signs out of it. */
function remove(client: Client, message: ClientMessageOf<'services.remove'>) {
  services = services.filter(item => item.id !== message.id);
  uses = Object.fromEntries(Object.entries(uses).filter(([, choice]) => choice?.service !== message.id));
  changed(client, message.requestId);
  if (message.id === 'chatgpt') chatgptSignOut();
}

function listModels(client: Client, message: ClientMessageOf<'services.listModels'>) {
  const saved = message.id ? services.find(item => item.id === message.id) : undefined;
  const baseUrl = saved?.baseUrl ?? message.baseUrl ?? '';
  setTimeout(() => {
    const models = modelsAt(baseUrl);
    client.send({
      t: 'services.models',
      requestId: message.requestId,
      models: models ?? [],
      ...(models ? {} : { error: 'the service did not answer' }),
    });
  }, 400);
}

function setUse(client: Client, message: ClientMessageOf<'uses.set'>) {
  const { use, choice } = message;
  if (choice) {
    const service = services.find(item => item.id === choice.service);
    const needs = use === 'stt' ? 'stt' : 'chat';
    if (!service?.can.includes(needs)) return refuse(client, 'That service cannot do this.', message.requestId);
  }
  const { [use]: _gone, ...rest } = uses;
  uses = choice ? { ...rest, [use]: choice } : rest;
  changed(client, message.requestId);
}

export const servicesDomain: MockDomain = {
  hello: client => client.send(stateMessage()),
  handlers: {
    'services.get': (client, message) => client.send(stateMessage(message.requestId)),
    'services.add': add,
    'services.update': update,
    'services.remove': remove,
    'services.listModels': listModels,
    'uses.set': setUse,
  },
};
