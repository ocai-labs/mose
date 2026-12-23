// An image made on a ChatGPT plan: one Responses request to the backend with the built-in image_generation tool,
// hosted by a chat model the account can use (as Codex makes its images), read back from the stream. The AI SDK's
// openai.tools.imageGeneration would do the same request, but it drops the revised prompt and fails its own schema on
// a call that ends without a picture, so this asks directly and words every way it can end.
//
// The answer's image_generation_call item carries the picture as base64 (`result`) and the prompt the image model was
// given (`revised_prompt`); an answer without one is a refusal, and the backend's own words are not passed on, apart
// from the model's reply text.

import { chatgptFailure } from './errors.ts';
import { type ChatGptFetchOptions, chatgptFetch } from './fetch.ts';
import type { ChatGptSession } from './session.ts';
import { collectResponse } from './sse.ts';

/** The sizes the image_generation tool takes; auto lets the model pick from the prompt. */
export const IMAGE_SIZES = ['1024x1024', '1536x1024', '1024x1536', 'auto'] as const;
export type ImageSize = (typeof IMAGE_SIZES)[number];
export type ImageQuality = 'auto' | 'low' | 'medium' | 'high';
export type ImageBackground = 'auto' | 'opaque' | 'transparent';

export interface ImageRequest {
  /** What to draw, in the user's words or the agent's. */
  prompt: string;
  /** The chat model that hosts the tool (the account's saved chat model). */
  model: string;
  size?: ImageSize;
  quality?: ImageQuality;
  background?: ImageBackground;
  signal?: AbortSignal;
}

/** One request's tokens, as the answer reports them (the image model's own counted in when it says so). */
export interface ImageUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
}

export interface GeneratedImage {
  png: Buffer;
  /** The prompt the image model was given, when the backend says. */
  revisedPrompt?: string;
  usage?: ImageUsage;
}

/**
 * Why no image came back. usage-limit, not-included, signed-out, rate-limited, model: as errors.ts words them;
 * no-image-tool: the plan or the model does not make images; refused: the model or the content rules said no;
 * failed: anything else.
 */
export type ImageErrorCode =
  | 'usage-limit'
  | 'not-included'
  | 'signed-out'
  | 'rate-limited'
  | 'model'
  | 'no-image-tool'
  | 'refused'
  | 'failed';

/** A failure worded for the user and the model; never holds a token or the backend's raw body. */
export class ChatGptImageError extends Error {
  readonly code: ImageErrorCode;
  constructor(code: ImageErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

type Json = Record<string, unknown>;

const KNOWN = new Set<string>(['usage-limit', 'not-included', 'signed-out', 'rate-limited', 'model']);
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const REPLY_MAX = 300;

const INSTRUCTIONS =
  "Make the image the user's message describes with the image_generation tool, once. Do not ask questions; " +
  'when something is left open, choose it yourself.';

const NO_IMAGE_TOOL = "This ChatGPT plan or model doesn't make images here. Try another model in Settings → Model.";
const REFUSED = 'ChatGPT declined to make this image under its content rules. Change the prompt and try again.';

const objectOf = (value: unknown) =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : undefined;
const textOf = (value: unknown) => (typeof value === 'string' ? value : '');

/** The Responses body for one image (chatgptFetch adds what the backend needs on top). */
export function imageRequestBody(request: ImageRequest): Json {
  return {
    model: request.model,
    instructions: INSTRUCTIONS,
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: request.prompt }] }],
    tools: [
      {
        type: 'image_generation',
        output_format: 'png',
        ...(request.size ? { size: request.size } : {}),
        ...(request.quality ? { quality: request.quality } : {}),
        ...(request.background ? { background: request.background } : {}),
      },
    ],
    tool_choice: { type: 'image_generation' },
    parallel_tool_calls: false,
    stream: true,
    store: false,
  };
}

/** The failure for an error object the backend sent (a refused request's body or a stream's error event). */
function imageFailure(status: number, error: Json, now: number): ChatGptImageError {
  const type = textOf(error.type);
  // chatgptFetch already put words a user can act on into the body of a refusal it knows.
  if (KNOWN.has(type) && typeof error.message === 'string')
    return new ChatGptImageError(type as ImageErrorCode, error.message);
  const known = chatgptFailure(status, { error }, now);
  if (known) return new ChatGptImageError(known.code as ImageErrorCode, known.message);
  const words = [type, textOf(error.code), textOf(error.param), textOf(error.message)].join(' ');
  if (/moderation|content[_ ]policy|safety|blocked/i.test(words)) return new ChatGptImageError('refused', REFUSED);
  if (/image[_ ]generation|image_gen|tool/i.test(words)) return new ChatGptImageError('no-image-tool', NO_IMAGE_TOOL);
  const at = status >= 400 ? ` (HTTP ${status})` : '';
  return new ChatGptImageError('failed', `ChatGPT could not make the image${at}. Try again shortly.`);
}

/** The model's own reply text in an answer without an image, shortened. */
function replyText(output: unknown[]): string {
  const parts: string[] = [];
  for (const item of output) {
    const content = objectOf(item)?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      const entry = objectOf(part);
      parts.push(textOf(entry?.text) || textOf(entry?.refusal));
    }
  }
  const text = parts.join(' ').replace(/\s+/g, ' ').trim();
  return text.length > REPLY_MAX ? `${text.slice(0, REPLY_MAX - 1)}…` : text;
}

const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0);

/** The answer's tokens, the image model's (tool_usage.image_gen) added when it reports them. */
function usageOf(response: Json): ImageUsage | undefined {
  const usage = objectOf(response.usage);
  const image = objectOf(objectOf(response.tool_usage)?.image_gen);
  if (!usage && !image) return undefined;
  return {
    inputTokens: count(usage?.input_tokens) + count(image?.input_tokens),
    cachedInputTokens: count(objectOf(usage?.input_tokens_details)?.cached_tokens),
    outputTokens: count(usage?.output_tokens) + count(image?.output_tokens),
    reasoningTokens: count(objectOf(usage?.output_tokens_details)?.reasoning_tokens),
  };
}

/** The image in a finished response, or the failure that says why there is none. */
export function imageFrom(response: Json): GeneratedImage {
  const output = Array.isArray(response.output) ? response.output : [];
  const calls = output.map(objectOf).filter(item => item?.type === 'image_generation_call');
  const call = calls.find(item => typeof item?.result === 'string' && item.result) ?? calls[0];
  if (!call) {
    const reply = replyText(output);
    throw new ChatGptImageError(
      'refused',
      reply ? `ChatGPT answered without making an image: “${reply}”` : 'ChatGPT answered without making an image.',
    );
  }
  const result = textOf(call.result);
  if (!result) throw new ChatGptImageError('refused', REFUSED);
  const png = Buffer.from(result, 'base64');
  if (!png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE))
    throw new ChatGptImageError('failed', 'ChatGPT sent an image that is not a PNG. Try again.');
  const revisedPrompt = textOf(call.revised_prompt).trim();
  const usage = usageOf(response);
  return { png, ...(revisedPrompt ? { revisedPrompt } : {}), ...(usage ? { usage } : {}) };
}

/** Sends the request; a network failure (not a stop) becomes a ChatGptImageError. */
async function send(session: ChatGptSession, request: ImageRequest, options: ChatGptFetchOptions): Promise<Response> {
  try {
    return await chatgptFetch(session, options)(`${session.backend.apiBaseUrl}/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(imageRequestBody(request)),
      ...(request.signal ? { signal: request.signal } : {}),
    });
  } catch (error) {
    if (request.signal?.aborted) throw error;
    throw new ChatGptImageError('failed', 'ChatGPT could not be reached. Try again shortly.');
  }
}

/**
 * One PNG made on the account with `request.model` hosting the image_generation tool. Throws a ChatGptImageError
 * (a stop throws the signal's reason).
 */
export async function generateImage(
  session: ChatGptSession,
  request: ImageRequest,
  options: ChatGptFetchOptions = {},
): Promise<GeneratedImage> {
  const now = options.now ?? Date.now;
  const response = await send(session, request, options);
  if (!response.ok) {
    const body = objectOf(await response.json().catch(() => undefined));
    throw imageFailure(response.status, objectOf(body?.error) ?? body ?? {}, now());
  }
  const collected = await collectResponse(response.body);
  if (!collected.ok) throw imageFailure(400, collected.error, now());
  return imageFrom(collected.response);
}
