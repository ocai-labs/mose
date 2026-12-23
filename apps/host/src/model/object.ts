// Hidden structured calls (`llm.object`): one model call with no tools whose answer is a value of a zod schema, for
// host work the user never sees in chat (a topic's title, a checkpoint summary). A bad answer or a failed call is
// tried once more; a second failure is logged and returned as `failed`, never thrown, so the caller decides what
// "no answer" means. The background role runs on the background model and falls back to the chat model.
import {
  generateText,
  type LanguageModel,
  type LanguageModelUsage,
  type ModelMessage,
  NoObjectGeneratedError,
  Output,
} from 'ai';
import type { z } from 'zod';
import { type TokenUse, tokenUse, type UsageSource } from './usage.ts';

export type ObjectRole = 'chat' | 'background';

export interface ObjectCall<T> {
  role: ObjectRole;
  system?: string | undefined;
  /** Sent before `prompt`, so a call can continue a conversation window. */
  messages?: ModelMessage[] | undefined;
  /** The final user message. */
  prompt: string;
  schema: z.ZodType<T>;
  signal?: AbortSignal | undefined;
}

export type ObjectResult<T> = { value: T } | { failed: true; reason: string };

export interface ObjectCaller {
  object<T>(call: ObjectCall<T>): Promise<ObjectResult<T>>;
}

/**
 * One attempt's tokens (cached and reasoning included, as the provider reports them) and whether it gave a value.
 * use, service, model: the model it ran on (a background call on the chat model is the chat model's use).
 */
export interface ObjectUsage extends TokenUse, UsageSource {
  role: ObjectRole;
  use: ObjectRole;
  ok: boolean;
}

/** A model a hidden call can run on: its id, and its service's id (absent: a fixed model). */
export interface ObjectModel {
  id: string;
  model: LanguageModel;
  service?: string | undefined;
}

export interface GenerateRequest<T> {
  model: LanguageModel;
  system?: string | undefined;
  messages: ModelMessage[];
  schema: z.ZodType<T>;
  signal?: AbortSignal | undefined;
}

/** One attempt. Throws when the call fails or the answer does not match the schema; a thrown error may carry `usage`. */
export type Generate = <T>(request: GenerateRequest<T>) => Promise<{ value: T; usage: TokenUse }>;

type MaybeTokens = Partial<LanguageModelUsage> | undefined;

export interface ObjectCallerDeps {
  models(): { chat?: ObjectModel | undefined; background?: ObjectModel | undefined };
  log(line: string): void;
  onUsage?(usage: ObjectUsage): void;
  /** Tests replace the model call; the default is the AI SDK's generateText with an object output. */
  generate?: Generate;
}

const ATTEMPTS = 2;
const ABORTED = { failed: true, reason: 'aborted' } as const;

export function createObjectCaller(deps: ObjectCallerDeps): ObjectCaller {
  const generate = deps.generate ?? generateObjectText;

  /** One attempt: the value, or why it failed. Usage is reported either way. */
  async function attempt<T>(
    call: ObjectCall<T>,
    picked: Picked,
    request: GenerateRequest<T>,
  ): Promise<ObjectResult<T>> {
    const source = {
      role: call.role,
      use: picked.use,
      ...(picked.model.service ? { service: picked.model.service } : {}),
      model: picked.model.id,
    };
    try {
      const { value, usage } = await generate(request);
      deps.onUsage?.({ ...source, ...usage, ok: true });
      return { value };
    } catch (error) {
      deps.onUsage?.({ ...source, ...usageOf(error), ok: false });
      return { failed: true, reason: error instanceof Error ? error.message : String(error) };
    }
  }

  return {
    async object<T>(call: ObjectCall<T>): Promise<ObjectResult<T>> {
      const picked = pickModel(deps.models(), call.role);
      if (!picked) return { failed: true, reason: 'no model' };
      const request: GenerateRequest<T> = {
        model: picked.model.model,
        system: call.system,
        messages: [...(call.messages ?? []), { role: 'user', content: call.prompt }],
        schema: call.schema,
        signal: call.signal,
      };
      let result: ObjectResult<T> = { failed: true, reason: 'unknown' };
      for (let n = 0; n < ATTEMPTS; n++) {
        if (call.signal?.aborted) return ABORTED;
        result = await attempt(call, picked, request);
        if ('value' in result) return result;
        if (call.signal?.aborted) return ABORTED;
      }
      deps.log(`[model] hidden ${call.role} call failed after ${ATTEMPTS} attempts: ${result.reason}`);
      return result;
    },
  };
}

/** The model a call runs on, and whose it is. */
interface Picked {
  use: ObjectRole;
  model: ObjectModel;
}

/** The background role runs on the background model when there is one, else on the chat model. */
function pickModel(models: ReturnType<ObjectCallerDeps['models']>, role: ObjectRole): Picked | undefined {
  if (role === 'background' && models.background) return { use: 'background', model: models.background };
  return models.chat ? { use: 'chat', model: models.chat } : undefined;
}

/**
 * generateText with `Output.object` (generateObject is deprecated in ai 7). The SDK's own retries are off, so each
 * attempt is exactly one model call and its usage is counted once.
 */
const generateObjectText: Generate = async request => {
  const result = await generateText({
    model: request.model,
    ...(request.system === undefined ? {} : { instructions: request.system }),
    messages: request.messages,
    output: Output.object({ schema: request.schema }),
    ...(request.signal === undefined ? {} : { abortSignal: request.signal }),
    maxRetries: 0,
  });
  return { value: result.output, usage: tokenUse(result.totalUsage) };
};

function usageOf(error: unknown): TokenUse {
  if (NoObjectGeneratedError.isInstance(error)) return tokenUse(error.usage);
  if (error && typeof error === 'object' && 'usage' in error) return tokenUse((error as { usage?: MaybeTokens }).usage);
  return tokenUse(undefined);
}
