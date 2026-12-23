// The one place that picks a model provider. The loop only sees a LanguageModel. The saved provider (Settings →
// Model, model/providers.ts) speaks OpenAI's API at its address; the Vercel AI Gateway's own address gets the
// Gateway's client, any other address (LM Studio, Ollama, DeepSeek, a local Qwen…) the OpenAI-compatible one. Either
// way the key goes only to the host the saved address names.
//
// Prompt caching: the prompt keeps a stable prefix (instructions.ts, turn-input.ts). OpenAI caches such a prefix by
// itself; Anthropic caches only up to the breakpoints a request marks. On the Gateway, `caching: 'auto'` has the
// Gateway mark them for the providers that need it, so every call on a Gateway model asks for it.
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { ReasoningEffort } from '@mose/protocol';
import { createGateway, defaultSettingsMiddleware, type LanguageModel, type ToolSet, wrapLanguageModel } from 'ai';

export interface ModelChoice {
  /** The id the service knows the model by, shown in the page ("deepseek/deepseek-v4.1-flash", "qwen3-8b"). */
  id: string;
  model: LanguageModel;
  /** The saved service's id (Settings → Usage counts the model's tokens under it); absent for a fixed model (tests). */
  service?: string;
  /** Tools the service runs itself (a ChatGPT plan's web_search), offered with the host's in a chat turn. */
  tools?: ToolSet;
}

/** What a model is reached with: the service's address (OpenAI's API, ending in /v1 for most) and its key. */
export interface ModelService {
  /** A PROVIDER_PRESETS id; also the provider's name in the AI SDK's errors and metadata. */
  preset: string;
  baseUrl: string;
  apiKey?: string | undefined;
}

const GATEWAY_HOST = 'ai-gateway.vercel.sh';

/** The Vercel AI Gateway's address: its own client (provider-qualified ids, its usage and caching reports). */
export function isGatewayAddress(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname.toLowerCase() === GATEWAY_HOST;
  } catch {
    return false;
  }
}

/** Every Gateway call's options: the Gateway marks the cache breakpoints (Anthropic's) itself. */
const GATEWAY_CACHING = defaultSettingsMiddleware({ settings: { providerOptions: { gateway: { caching: 'auto' } } } });

/**
 * `choice` asking for `effort` on every call that names none itself. The AI SDK maps it per service: the Gateway hands
 * it to the model's provider, OpenAI's Responses API (ChatGPT) sends reasoning.effort, an OpenAI-compatible service
 * reasoning_effort. Without an effort the choice is left as it is (the service's default).
 */
export function withEffort(choice: ModelChoice, effort: ReasoningEffort | undefined): ModelChoice {
  if (!effort || typeof choice.model === 'string' || choice.model.specificationVersion !== 'v4') return choice;
  const model = wrapLanguageModel({
    model: choice.model,
    middleware: {
      specificationVersion: 'v4',
      transformParams: async ({ params }) => ({ ...params, reasoning: params.reasoning ?? effort }),
    },
  });
  return { ...choice, model };
}

/** `id` on `service`. The Gateway's client stays on the Gateway's host (its default address there). */
export function selectModel(service: ModelService, id: string): ModelChoice {
  if (isGatewayAddress(service.baseUrl)) {
    // Without a key the Gateway's client would read AI_GATEWAY_API_KEY by itself; an empty one fails the call instead.
    const gateway = createGateway({ apiKey: service.apiKey ?? '' });
    return { id, model: wrapLanguageModel({ model: gateway(id), middleware: GATEWAY_CACHING }) };
  }
  const provider = createOpenAICompatible({
    name: service.preset,
    baseURL: service.baseUrl,
    ...(service.apiKey ? { apiKey: service.apiKey } : {}),
    // Token counts in streamed answers (Settings → Usage, the context meter).
    includeUsage: true,
    // A screenshot in a tool result goes as an image part. Off, the client writes the parts out as JSON text: the
    // base64 then counts as text (one screenshot, ~250k tokens) and the model never sees the picture. llama.cpp's
    // server takes the parts; other services are left as they were until tried.
    ...(service.preset === 'lmstudio' ? { supportsMultiPartToolContent: true } : {}),
  });
  return { id, model: provider.chatModel(id) };
}
