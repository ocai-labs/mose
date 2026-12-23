// The models a ChatGPT account can use, and the AI SDK model for one of them.
// GET {apiBaseUrl}/models?client_version=… lists them as Codex sees them ({ models: [{ slug, display_name,
// visibility, supported_in_api, priority, … }] }); only those shown in a picker (visibility "list") are kept. When the
// list cannot be read, FALLBACK_MODELS stands in, so the picker is never empty for a signed-in account.
import { createOpenAI } from '@ai-sdk/openai';
import { defaultSettingsMiddleware, type LanguageModel, wrapLanguageModel } from 'ai';
import { ChatGptAuthError } from './auth/tokens.ts';
import { type ChatGptFetchOptions, chatgptFetch } from './fetch.ts';
import type { ChatGptSession } from './session.ts';

export interface ChatGptModel {
  id: string;
  displayName: string;
  description?: string;
  /** The reasoning efforts the model takes (supported_reasoning_levels), in the backend's order. */
  efforts?: string[];
  /** default_reasoning_level. */
  defaultEffort?: string;
  /** context_window, in tokens. */
  contextWindow?: number;
}

const EFFORT = /^[a-z]{1,16}$/;
/** supported_reasoning_levels: [{ effort, description }] (or plain names). */
function effortsOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const names = value.map(item => (typeof item === 'string' ? item : (item as { effort?: unknown } | null)?.effort));
  return [...new Set(names.filter((name): name is string => typeof name === 'string' && EFFORT.test(name)))];
}

/** Shown when the list cannot be read; the backend still says no to one the plan does not include. */
export const FALLBACK_MODELS: readonly ChatGptModel[] = [
  { id: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol' },
  { id: 'gpt-6.2-astra', displayName: 'GPT-6.2-Astra' },
  { id: 'gpt-5.6-luna', displayName: 'GPT-5.6-Luna' },
];

export const DEFAULT_MODEL = FALLBACK_MODELS[0]!.id;

const MODEL_ID = /^[\w.:/@+-]{1,128}$/;
const text = (value: unknown, max: number) =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined;

/** The pickable models in a list answer, by priority (the backend's order when it gives none). */
export function modelsFrom(answer: unknown): ChatGptModel[] {
  const list = (answer as { models?: unknown } | null)?.models;
  if (!Array.isArray(list)) return [];
  const kept: { model: ChatGptModel; priority: number; index: number }[] = [];
  const seen = new Set<string>();
  list.forEach((item, index) => {
    const entry = item as Record<string, unknown> | null;
    const id = entry?.slug;
    if (typeof id !== 'string' || !MODEL_ID.test(id) || seen.has(id)) return;
    if (entry?.visibility !== undefined && entry.visibility !== 'list') return;
    if (entry?.supported_in_api === false) return;
    seen.add(id);
    const description = text(entry?.description, 300);
    const efforts = effortsOf(entry?.supported_reasoning_levels);
    const defaultEffort = entry?.default_reasoning_level;
    const contextWindow = entry?.context_window;
    kept.push({
      model: {
        id,
        displayName: text(entry?.display_name, 128) ?? id,
        ...(description ? { description } : {}),
        ...(efforts.length ? { efforts } : {}),
        ...(typeof defaultEffort === 'string' && EFFORT.test(defaultEffort) ? { defaultEffort } : {}),
        ...(Number.isSafeInteger(contextWindow) && (contextWindow as number) > 0
          ? { contextWindow: contextWindow as number }
          : {}),
      },
      priority: typeof entry?.priority === 'number' ? entry.priority : Number.MAX_SAFE_INTEGER,
      index,
    });
  });
  return kept.sort((a, b) => a.priority - b.priority || a.index - b.index).map(entry => entry.model);
}

/** The account's models; FALLBACK_MODELS when they cannot be read. Throws only a ChatGptAuthError (signed out). */
export async function listModels(session: ChatGptSession, options: ChatGptFetchOptions = {}): Promise<ChatGptModel[]> {
  const { apiBaseUrl, clientVersion } = session.backend;
  const fetcher = chatgptFetch(session, options);
  let response: Response;
  try {
    response = await fetcher(`${apiBaseUrl}/models?client_version=${encodeURIComponent(clientVersion)}`, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    if (error instanceof ChatGptAuthError) throw error;
    return [...FALLBACK_MODELS];
  }
  if (response.status === 401) throw new ChatGptAuthError('expired');
  if (!response.ok) return [...FALLBACK_MODELS];
  const models = modelsFrom(await response.json().catch(() => undefined));
  return models.length ? models : [...FALLBACK_MODELS];
}

/**
 * The AI SDK model `id` on the account: OpenAI's Responses model, with the ChatGPT fetch, nothing stored (so earlier
 * reasoning is sent back encrypted, not by id) and treated as a reasoning model whatever its name.
 */
export function chatgptModel(session: ChatGptSession, id: string, options: ChatGptFetchOptions = {}): LanguageModel {
  const provider = createOpenAI({
    name: 'chatgpt',
    baseURL: session.backend.apiBaseUrl,
    // Replaced by the account's access token in chatgptFetch.
    apiKey: 'chatgpt-account',
    fetch: chatgptFetch(session, options),
  });
  return wrapLanguageModel({
    model: provider.responses(id),
    middleware: defaultSettingsMiddleware({
      settings: {
        providerOptions: {
          // includeWebSearchSources: no `web_search_call.action.sources` include (Codex sends none, and it lists every
          // page a search touched); the pages the answer cites come as url_citation annotations instead.
          openai: { store: false, forceReasoning: true, reasoningSummary: 'auto', includeWebSearchSources: false },
        },
      },
    }),
  });
}
