// A service's models, by what each does: chat (a language model), stt (speech to text)
// or tts (text to speech). GET <baseUrl>/models (OpenAI's list: { data: [{ id }] }), read without following redirects
// so a key never goes on to another host.
// - The AI Gateway says with each model's `type`: language → chat, transcription → stt, speech → tts; any other type is
//   dropped. A speech model tagged `websocket-transcription` can transcribe as the user speaks (streaming).
// - A list without types (OpenAI, Groq, a service on this computer, custom) is read by the ids: transcribe or whisper →
//   stt; tts → tts; embeddings, moderation, images, realtime, audio previews and search are dropped; the rest is chat.
//   A service that does only one thing (a local speech service, DeepSeek) has every model it lists do that.
// - The ChatGPT sign-in: the account's own models as chat (with their reasoning efforts), and its dictation as stt.
import type { ChatGptModel } from '@mose/chatgpt';
import { type Capability, CHATGPT_DICTATION_MODEL, type ServiceModel } from '@mose/protocol';
import { GATEWAY_EFFORTS, ServiceRefusal, validEffort, validModel } from './service-rules.ts';

/** The most model ids one list keeps. */
const MAX_MODELS = 500;
const LIST_TIMEOUT_MS = 10_000;

export interface ListedModel {
  id: string;
  can: Capability;
  name?: string;
  description?: string;
  /** The service tags it `reasoning` (the AI Gateway's list). */
  reasoning?: true;
  /** It transcribes as the user speaks (the AI Gateway's `websocket-transcription` tag). */
  streaming?: true;
  /** Its context window in tokens, when the list says. */
  contextWindow?: number;
}

/** The context window fields services put in their model list: the AI Gateway's context_window, OpenRouter's
 * context_length, vLLM's max_model_len, LM Studio's loaded_context_length and max_context_length. */
const WINDOW_FIELDS = [
  'context_window',
  'context_length',
  'max_model_len',
  'loaded_context_length',
  'max_context_length',
] as const;
function windowOf(entry: Record<string, unknown> | null): number | undefined {
  for (const field of WINDOW_FIELDS) {
    const value = entry?.[field];
    if (Number.isSafeInteger(value) && (value as number) >= 1024) return value as number;
  }
  return undefined;
}

/** Trimmed and clipped; undefined for anything but text. */
const text = (value: unknown, max: number) =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined;

/** The Gateway's model types. */
const TYPES: Partial<Record<string, Capability>> = { language: 'chat', transcription: 'stt', speech: 'tts' };
/** Ids of models no use takes. */
const DROPPED = /embedding|moderation|image|dall-e|realtime|audio-preview|search/i;

/** What a model does, by its type, else by its id (`only`: the one thing the service does); undefined: dropped. */
export function capabilityOf(id: string, type: unknown, only?: Capability): Capability | undefined {
  if (typeof type === 'string') return TYPES[type];
  if (DROPPED.test(id)) return undefined;
  if (only) return only;
  if (/transcribe|whisper/i.test(id)) return 'stt';
  if (/tts/i.test(id)) return 'tts';
  return 'chat';
}

/** One entry of a model list; undefined for a bad id or a model no use takes. */
function listedModel(item: unknown, only: Capability | undefined): ListedModel | undefined {
  const entry = item as { id?: unknown; type?: unknown; name?: unknown; description?: unknown; tags?: unknown } | null;
  const id = entry?.id;
  if (typeof id !== 'string' || !validModel(id)) return undefined;
  const can = capabilityOf(id, entry?.type, only);
  if (!can) return undefined;
  const name = text(entry?.name, 128);
  const description = text(entry?.description, 300);
  const tags = Array.isArray(entry?.tags) ? entry.tags : [];
  const contextWindow = windowOf(entry as Record<string, unknown> | null);
  return {
    id,
    can,
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    ...(can === 'chat' && tags.includes('reasoning') ? { reasoning: true as const } : {}),
    ...(can === 'stt' && tags.includes('websocket-transcription') ? { streaming: true as const } : {}),
    ...(contextWindow ? { contextWindow } : {}),
  };
}

/** GET <baseUrl>/models; throws a ServiceRefusal with a short reason. */
async function fetchModelList(baseUrl: string, apiKey: string | undefined, fetcher: typeof fetch): Promise<unknown[]> {
  let response: Response;
  try {
    response = await fetcher(`${baseUrl}/models`, {
      headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
      redirect: 'error',
    });
  } catch {
    throw new ServiceRefusal('Could not reach the service.');
  }
  if (response.status === 401 || response.status === 403)
    throw new ServiceRefusal('The service did not accept the key.');
  if (!response.ok) throw new ServiceRefusal(`The service answered ${response.status}.`);
  const body = (await response.json().catch(() => null)) as { data?: unknown } | null;
  if (!Array.isArray(body?.data)) throw new ServiceRefusal('The service did not list its models.');
  return body.data;
}

/**
 * The models at `baseUrl` by id, each with what it does (`only`: the one thing the service does, for a list without
 * types). Throws a ServiceRefusal with a short reason.
 */
export async function readModels(
  baseUrl: string,
  apiKey: string | undefined,
  fetcher: typeof fetch = fetch,
  only?: Capability,
): Promise<ListedModel[]> {
  const byId = new Map<string, ListedModel>();
  for (const item of await fetchModelList(baseUrl, apiKey, fetcher)) {
    const model = listedModel(item, only);
    if (model && !byId.has(model.id)) byId.set(model.id, model);
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id)).slice(0, MAX_MODELS);
}

/** A listed model for a use's picker: a Gateway chat model tagged `reasoning` offers low to high, others none. */
export function serviceModel(model: ListedModel): ServiceModel {
  return {
    model: model.id,
    displayName: model.name ?? model.id,
    ...(model.description ? { description: model.description } : {}),
    ...(model.reasoning ? { efforts: GATEWAY_EFFORTS } : {}),
    can: model.can,
    ...(model.streaming ? { streaming: true } : {}),
  };
}

/** A ChatGPT model's efforts the AI SDK knows, and its default when that is one of them. */
function accountEfforts(model: { efforts?: string[]; defaultEffort?: string }) {
  const efforts = (model.efforts ?? []).filter(validEffort);
  const fallback = model.defaultEffort;
  return {
    ...(efforts.length ? { efforts } : {}),
    ...(validEffort(fallback) && efforts.includes(fallback) ? { defaultEffort: fallback } : {}),
  };
}

/** The ChatGPT sign-in's models: the account's chat models, then its dictation. */
export function accountModels(models: ChatGptModel[]): ServiceModel[] {
  return [
    ...models.map(
      (model): ServiceModel => ({
        model: model.id,
        displayName: model.displayName,
        ...(model.description ? { description: model.description } : {}),
        ...accountEfforts(model),
        can: 'chat',
      }),
    ),
    { model: CHATGPT_DICTATION_MODEL, displayName: 'ChatGPT dictation', can: 'stt' },
  ];
}
