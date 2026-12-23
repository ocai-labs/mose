// image_generate: the agent makes a picture on the signed-in ChatGPT plan (@mose/chatgpt images.ts) and saves it as a
// PNG in /work/images. It is offered only while the saved provider is the `chatgpt` preset with an account signed in:
// the saved chat model hosts the image tool, so the picture counts against the plan the turns run on, and its tokens go
// into Settings → Usage with the turn. The model gets the path and a Markdown picture to put in its reply, where the
// page shows it from the workspace (apps/web markdown-media.tsx), as deck_write hands back a link to its deck.
import {
  ChatGptImageError,
  type ChatGptSession,
  type GeneratedImage,
  generateImage,
  IMAGE_SIZES,
  type ImageRequest,
} from '@mose/chatgpt';
import { z } from 'zod';
import type { TokenUse } from '../model/usage.ts';
import { type HostTool, ToolError, textOutcome } from '../tools/host-tool.ts';
import { docFileName } from './docs.ts';
import { WorkFileError, type WorkFiles } from './files.ts';
import { IMAGES_DIR, WorkPathError } from './paths.ts';

export const MAX_PROMPT_CHARS = 4000;
const MAX_NAME_CHARS = 60;
/** `-2` … `-100` after a name that is taken. */
const MAX_SUFFIX = 100;
/** An image takes up to a minute or two; past this the call gives up. */
const TIMEOUT_MS = 5 * 60_000;

/** The account the image is made on, and the chat model that hosts the image tool. */
export interface ImageAccount {
  session: ChatGptSession;
  model: string;
}

export interface ImageToolDeps {
  files: Pick<WorkFiles, 'write'>;
  /** The signed-in account while the saved provider is the `chatgpt` preset; undefined: the tool is not offered. */
  account(): ImageAccount | undefined;
  /** Counts the request's tokens with the turn (Settings → Usage), on the account's model. */
  usage?(use: TokenUse, turnId: string, model: string): void;
  /** Tests replace the request. */
  generate?: (session: ChatGptSession, request: ImageRequest) => Promise<GeneratedImage>;
  now?: () => Date;
}

/** The PNG's file name: the name asked for (or image-<UTC time>), made safe as document names are, with `.png`. */
export function imageFileName(name: string | undefined, now: Date, suffix = ''): string {
  const asked = name
    ?.trim()
    .replace(/\.png$/i, '')
    .trim();
  const stamp = now.toISOString().slice(0, 19).replace('T', '-').replaceAll(':', '');
  return docFileName(asked || `image-${stamp}`, suffix).replace(/\.md$/, '.png');
}

/** Writes the PNG under a name nothing has yet (`-2`, `-3` … when taken); returns its path. */
async function save(files: ImageToolDeps['files'], png: Buffer, name: string | undefined, now: Date): Promise<string> {
  try {
    for (let n = 1; n <= MAX_SUFFIX; n++) {
      const path = `${IMAGES_DIR}/${imageFileName(name, now, n === 1 ? '' : `-${n}`)}`;
      try {
        await files.write(path, png, { expectedVersion: 'absent' });
        return path;
      } catch (error) {
        if (!(error instanceof WorkFileError) || error.code !== 'exists') throw error;
      }
    }
  } catch (error) {
    if (error instanceof WorkFileError || error instanceof WorkPathError)
      throw new ToolError(`The image was made but could not be saved: ${error.message}`);
    throw error;
  }
  throw new ToolError('Too many images have this name; choose another name.');
}

const tokens = (usage: NonNullable<GeneratedImage['usage']>): TokenUse => ({
  input: usage.inputTokens,
  cached: usage.cachedInputTokens,
  output: usage.outputTokens,
  reasoning: usage.reasoningTokens,
});

/** A Markdown picture of a workspace file: the path in <…> (it may hold spaces), alt text without brackets. */
export const imageMarkdown = (path: string, alt: string) => `![${alt.replace(/[[\]\r\n]/g, ' ').trim()}](<${path}>)`;

/** The image, or a ToolError worded for the model (a stop of the turn is thrown as it is). */
async function make(
  generate: NonNullable<ImageToolDeps['generate']>,
  account: ImageAccount,
  request: Omit<ImageRequest, 'model' | 'signal'>,
  stop: AbortSignal,
): Promise<GeneratedImage> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  try {
    return await generate(account.session, {
      ...request,
      model: account.model,
      signal: AbortSignal.any([stop, timeout]),
    });
  } catch (error) {
    if (error instanceof ChatGptImageError) throw new ToolError(error.message);
    if (timeout.aborted && !stop.aborted) throw new ToolError('ChatGPT took too long to make the image. Try again.');
    throw error;
  }
}

export function imageTool(deps: ImageToolDeps): HostTool<{
  prompt: string;
  size?: (typeof IMAGE_SIZES)[number] | undefined;
  name?: string | undefined;
}> {
  const generate = deps.generate ?? generateImage;
  return {
    name: 'image_generate',
    description: `Make a picture from a text prompt on the user's ChatGPT plan and save it as a PNG in ${IMAGES_DIR}/. Describe the whole picture in the prompt: subject, style, composition, colours, and any text it should show, word for word. Returns the path, the prompt the image model was given, and a Markdown picture: put that Markdown on its own line in your reply so the user sees the image.`,
    inputSchema: z.object({
      prompt: z.string().min(1).max(MAX_PROMPT_CHARS),
      size: z
        .enum(IMAGE_SIZES)
        .optional()
        .describe(
          '1024x1024 square, 1536x1024 landscape, 1024x1536 portrait; auto (the default) picks from the prompt',
        ),
      name: z
        .string()
        .max(MAX_NAME_CHARS)
        .optional()
        .describe('A short file name, such as fox-in-snow; omit for one with the time'),
    }),
    execute: async ({ prompt, size, name }, { scope }) => {
      const account = deps.account();
      if (!account) throw new ToolError('Images need the ChatGPT plan as the model provider (Settings → Model).');
      const image = await make(generate, account, { prompt, ...(size ? { size } : {}) }, scope.signal);
      if (image.usage) deps.usage?.(tokens(image.usage), scope.turnId, account.model);
      const path = await save(deps.files, image.png, name, deps.now?.() ?? new Date());
      const title = path.slice(IMAGES_DIR.length + 1);
      return textOutcome(
        true,
        JSON.stringify({
          path,
          title,
          ...(image.revisedPrompt ? { revisedPrompt: image.revisedPrompt } : {}),
          markdown: imageMarkdown(path, title.replace(/\.png$/, '')),
        }),
      );
    },
  };
}
