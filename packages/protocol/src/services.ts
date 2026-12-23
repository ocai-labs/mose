// Settings → AI services: the services this host is connected to (a ChatGPT sign-in, an API
// key, a service on this computer), each configured once, and the uses (chat, browser, background, speech input) that
// each pick one service's model. Replaces provider.* (settings.ts) and voice.get / voice.useStt / voice.removeStt /
// voice.state (voice.ts); the /voice stt.* frames stay as they are.
//
// Key rules, as for provider.use before: only the preset, the address, the key's last 4 characters and the models reach
// a page or a log; a key goes only to an https address (plain http only on this computer: keyAddressOk); a saved key
// stays with the address it was saved for; a keyless preset never gets one.
import { z } from 'zod';
import { keyAddressOk, ModelOptionSchema, ReasoningEffortSchema } from './settings.ts';
import { kindsOf, opt, str, tagged } from './shape.ts';

const requestId = str;

/** What a service can do: chat (language models), stt (speech to text), tts (text to speech; no use yet). */
export const CAPABILITIES = ['chat', 'stt', 'tts'] as const;
export const CapabilitySchema = z.enum(CAPABILITIES);
export type Capability = z.infer<typeof CapabilitySchema>;

/** The uses a service's model can be picked for, and the capability each needs. tts comes with read-aloud. */
export const USES = ['chat', 'browser', 'background', 'stt'] as const;
export const UseSchema = z.enum(USES);
export type Use = z.infer<typeof UseSchema>;
export const CAPABILITY_OF_USE: Record<Use, Capability> = {
  chat: 'chat',
  browser: 'chat',
  background: 'chat',
  stt: 'stt',
};

/**
 * The services the Add service page offers. can: what it does (custom: what the user ticks). keyless: no key (it runs
 * on this computer). edit: the address has a part to fill in. account: a sign-in, not a key (chatgpt.* signs in; there
 * is only ever one, its id is `chatgpt`). group: where Add service lists it.
 */
export const SERVICE_PRESETS = [
  {
    id: 'chatgpt',
    label: 'ChatGPT',
    baseUrl: 'https://chatgpt.com/backend-api/codex',
    account: true,
    can: ['chat', 'stt'],
    group: 'account',
  },
  {
    id: 'gateway',
    label: 'Vercel AI Gateway',
    baseUrl: 'https://ai-gateway.vercel.sh/v1',
    can: ['chat', 'stt', 'tts'],
    group: 'key',
  },
  { id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', can: ['chat', 'stt', 'tts'], group: 'key' },
  { id: 'groq', label: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', can: ['chat', 'stt'], group: 'key' },
  { id: 'openrouter', label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', can: ['chat'], group: 'key' },
  { id: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com', can: ['chat'], group: 'key' },
  { id: 'kimi', label: 'Kimi (Moonshot)', baseUrl: 'https://api.moonshot.cn/v1', can: ['chat'], group: 'key' },
  { id: 'glm', label: 'GLM (Zhipu)', baseUrl: 'https://open.bigmodel.cn/api/v1', can: ['chat'], group: 'key' },
  { id: 'minimax', label: 'MiniMax', baseUrl: 'https://api.minimax.io/v1', can: ['chat'], group: 'key' },
  {
    id: 'fireworks',
    label: 'Fireworks',
    baseUrl: 'https://api.fireworks.ai/inference/v1',
    can: ['chat'],
    group: 'key',
  },
  {
    id: 'azure',
    label: 'Azure OpenAI',
    baseUrl: 'https://YOUR-RESOURCE.openai.azure.com/openai/v1',
    edit: true,
    can: ['chat'],
    group: 'key',
  },
  {
    id: 'ollama',
    label: 'Ollama',
    baseUrl: 'http://host.docker.internal:11434/v1',
    keyless: true,
    can: ['chat'],
    group: 'local',
  },
  {
    id: 'lmstudio',
    label: 'LM Studio',
    baseUrl: 'http://host.docker.internal:1234/v1',
    keyless: true,
    can: ['chat'],
    group: 'local',
  },
  {
    id: 'local-stt',
    label: 'Local speech service',
    baseUrl: 'http://host.docker.internal:8000/v1',
    keyless: true,
    edit: true,
    can: ['stt'],
    group: 'local',
  },
  { id: 'custom', label: 'Custom', baseUrl: '', edit: true, can: [], group: 'other' },
] as const satisfies readonly {
  id: string;
  label: string;
  baseUrl: string;
  can: readonly Capability[];
  group: 'account' | 'key' | 'local' | 'other';
  keyless?: boolean;
  edit?: boolean;
  account?: boolean;
}[];
export type ServicePreset = (typeof SERVICE_PRESETS)[number];
export type ServicePresetId = ServicePreset['id'];
export const ServicePresetSchema = z.enum(
  SERVICE_PRESETS.map(preset => preset.id) as [ServicePresetId, ...ServicePresetId[]],
);
export const servicePresetOf = (id: string): ServicePreset | undefined =>
  SERVICE_PRESETS.find(preset => preset.id === id);

/** The model id the ChatGPT service's speech input goes by (ChatGPT's own dictation). */
export const CHATGPT_DICTATION_MODEL = 'chatgpt-dictation';

/**
 * A saved service as pages see it. can: what it does (a preset's, or what the user ticked for custom). last4: the
 * key's last 4 characters, when it has a key. problem: why it cannot be used now (signed-out: the ChatGPT sign-in
 * ended), absent when it can.
 */
export const ServiceSummarySchema = z.object({
  id: str,
  preset: str,
  baseUrl: str,
  last4: opt(str),
  can: z.array(CapabilitySchema),
  problem: opt(z.enum(['signed-out'])),
});
export type ServiceSummary = z.infer<typeof ServiceSummarySchema>;

/** One use's pick: a saved service's model, and for chat its reasoning effort (absent: the service's default). */
export const UseChoiceSchema = z.object({
  service: str.min(1).max(64),
  model: str.min(1).max(128),
  effort: opt(ReasoningEffortSchema),
});
export type UseChoice = z.infer<typeof UseChoiceSchema>;

/** Each use's pick; absent: none (chat: Send is blocked; browser: the chat model drives the browser; background: the
 * chat model; stt: the microphone opens Settings). */
export const UsesSchema = z.object({
  chat: opt(UseChoiceSchema),
  browser: opt(UseChoiceSchema),
  background: opt(UseChoiceSchema),
  stt: opt(UseChoiceSchema),
});
export type Uses = z.infer<typeof UsesSchema>;

/** A service's model for a use's picker: ModelOption plus what it does. streaming: it can transcribe as you speak
 * (a speech model the service tags so; nothing uses it yet). */
export const ServiceModelSchema = ModelOptionSchema.extend({
  can: CapabilitySchema,
  streaming: opt(z.boolean()),
});
export type ServiceModel = z.infer<typeof ServiceModelSchema>;

const keyTravelsSafely = ({ baseUrl, apiKey }: { baseUrl?: string | undefined; apiKey?: string | undefined }) =>
  apiKey === undefined || (baseUrl !== undefined && keyAddressOk(baseUrl));
const keyOverHttps = { message: 'A key goes only to an https address (http only on localhost)', path: ['baseUrl'] };
const capabilities = z.array(CapabilitySchema).max(CAPABILITIES.length);

export const servicesClientMessages = [
  /** Each answers services.state. */
  tagged('services.get', { requestId }),
  /**
   * A new service (not chatgpt: chatgpt.signIn adds that one). apiKey: required unless the preset is keyless or the
   * address is on this computer and the service does not ask for one. can: only for custom (at least one).
   */
  tagged('services.add', {
    requestId,
    preset: ServicePresetSchema,
    baseUrl: str.max(512),
    apiKey: opt(str.max(512)),
    can: opt(capabilities),
  }).refine(keyTravelsSafely, keyOverHttps),
  /** Changes a saved service. baseUrl changed without apiKey: its saved key is dropped (a key stays with its address). */
  tagged('services.update', {
    requestId,
    id: str.min(1).max(64),
    baseUrl: opt(str.max(512)),
    apiKey: opt(str.max(512)),
    can: opt(capabilities),
  }).refine(keyTravelsSafely, keyOverHttps),
  /** Removes a service (chatgpt: also signs out); the uses on it become empty. */
  tagged('services.remove', { requestId, id: str.min(1).max(64) }),
  /**
   * The models of a saved service (id), or of one being added (preset, baseUrl, apiKey: the key rules of services.add;
   * without apiKey none is sent). Answers services.models.
   */
  tagged('services.listModels', {
    requestId,
    id: opt(str.min(1).max(64)),
    preset: opt(ServicePresetSchema),
    baseUrl: opt(str.max(512)),
    apiKey: opt(str.max(512)),
  })
    .refine(keyTravelsSafely, keyOverHttps)
    .refine(({ id, preset, baseUrl }) => (id === undefined) !== (preset === undefined || baseUrl === undefined), {
      message: 'Either a saved service or a preset and an address',
      path: ['id'],
    }),
  /** Sets one use; choice null clears it. The service must do what the use needs (CAPABILITY_OF_USE). Answers
   * services.state. */
  tagged('uses.set', { requestId, use: UseSchema, choice: UseChoiceSchema.nullable() }),
] as const;

export const servicesServerMessages = [
  /** The answer to services.*, uses.set; also sent to every page whenever they change (then without requestId), so
   * the composer's microphone knows whether it can listen. added: the id services.add gave the new service. */
  tagged('services.state', {
    requestId: opt(str),
    services: z.array(ServiceSummarySchema),
    uses: UsesSchema,
    added: opt(str),
  }),
  /** The service's models by capability, or why they could not be read. */
  tagged('services.models', { requestId, models: z.array(ServiceModelSchema), error: opt(str) }),
] as const;

export const SERVICES_KINDS = kindsOf(servicesClientMessages);
