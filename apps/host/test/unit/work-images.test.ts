// image_generate: a PNG made on the ChatGPT plan lands in /work/images under a safe, unused name, the model gets the
// path and a Markdown picture, the tokens count with the turn, failures come back worded, and the tool is offered only
// while chat runs on the `chatgpt` service with an account signed in.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChatGptImageError, ChatGptSession, codexBackend, type GeneratedImage, type ImageRequest } from '@mose/chatgpt';
import { describe, expect, it } from 'vitest';
import type { TokenUse } from '../../src/model/usage.ts';
import { ToolError, type TurnScope } from '../../src/tools/host-tool.ts';
import { toolTitle } from '../../src/tools/registry.ts';
import { runTool } from '../../src/tools/wrapper.ts';
import { imageFileName, imageMarkdown, imageTool } from '../../src/work/image-tool.ts';
import { Workspace } from '../../src/work/workspace.ts';
import { MemoryWorkFiles } from './helpers/memory-work-files.ts';

const PNG = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.from('picture')]);
const NOW = new Date('2026-12-11T06:30:45Z');

const signedOut = () =>
  new ChatGptSession({ backend: codexBackend, store: { read: () => undefined, write: () => {} } });

const scope = (signal = new AbortController().signal) =>
  ({ conversation: 'main', turnId: 'turn-1', signal }) as TurnScope;

function setup(generate: (request: ImageRequest) => Promise<GeneratedImage>, signedIn = true) {
  const files = new MemoryWorkFiles();
  const used: [TokenUse, string, string][] = [];
  const requests: ImageRequest[] = [];
  const tool = imageTool({
    files,
    account: () => (signedIn ? { session: signedOut(), model: 'gpt-test' } : undefined),
    usage: (use, turnId, model) => used.push([use, turnId, model]),
    generate: (_session, request) => {
      requests.push(request);
      return generate(request);
    },
    now: () => NOW,
  });
  const call = async (input: { prompt: string; size?: '1024x1024' | 'auto'; name?: string }) => {
    const outcome = await tool.execute(input, { callId: 'c1', scope: scope() });
    const part = outcome.content[0];
    return JSON.parse(part?.type === 'text' ? part.text : 'null') as Record<string, string>;
  };
  return { files, used, requests, tool, call };
}

const made = async (): Promise<GeneratedImage> => ({
  png: PNG,
  revisedPrompt: 'A red fox in snow',
  usage: { inputTokens: 40, cachedInputTokens: 8, outputTokens: 12, reasoningTokens: 4 },
});

describe('image file names', () => {
  it('come from the name asked for, made safe, or from the time', () => {
    expect(imageFileName('fox in snow', NOW)).toBe('fox in snow.png');
    expect(imageFileName('fox.png', NOW, '-2')).toBe('fox-2.png');
    expect(imageFileName('../../etc/passwd', NOW)).toBe('-..-etc-passwd.png');
    expect(imageFileName('  ', NOW)).toBe('image-2026-12-11-063045.png');
    expect(imageFileName(undefined, NOW)).toBe('image-2026-12-11-063045.png');
    expect(Buffer.byteLength(imageFileName('狐'.repeat(60), NOW, '-100'))).toBeLessThanOrEqual(255);
  });

  it('go into a Markdown picture that keeps spaces and brackets out of the way', () => {
    expect(imageMarkdown('/work/images/fox in snow.png', 'fox [1]')).toBe('![fox  1](</work/images/fox in snow.png>)');
  });
});

describe('image_generate', () => {
  it('saves the PNG in /work/images and gives the model its path and a picture for the reply', async () => {
    const { files, used, requests, call } = setup(made);
    const result = await call({ prompt: 'a fox in snow', size: '1024x1024', name: 'fox' });
    expect(result).toEqual({
      path: '/work/images/fox.png',
      title: 'fox.png',
      revisedPrompt: 'A red fox in snow',
      markdown: '![fox](</work/images/fox.png>)',
    });
    expect(files.files.get('/work/images/fox.png')?.bytes.equals(PNG)).toBe(true);
    expect(requests[0]).toMatchObject({ prompt: 'a fox in snow', model: 'gpt-test', size: '1024x1024' });
    expect(used).toEqual([[{ input: 40, cached: 8, output: 12, reasoning: 4 }, 'turn-1', 'gpt-test']]);
  });

  it('never writes over an earlier image', async () => {
    const { files, call } = setup(made);
    await call({ prompt: 'a fox', name: 'fox' });
    const second = await call({ prompt: 'another fox', name: 'fox' });
    expect(second.path).toBe('/work/images/fox-2.png');
    expect([...files.files.keys()]).toEqual(['/work/images/fox.png', '/work/images/fox-2.png']);
  });

  it("hands the account's refusal to the model in its own words", async () => {
    const { tool, files } = setup(async () => {
      throw new ChatGptImageError('usage-limit', "The ChatGPT plan's usage limit is reached.");
    });
    const outcome = await runTool(tool, { prompt: 'x' }, 'c1', {
      ...scope(),
      current: () => true,
      cards: { start: () => {}, finish: () => {} },
      markBrowserUsed: () => {},
      redactor: { text: (text: string) => text },
    } as unknown as TurnScope);
    expect(outcome).toMatchObject({
      success: false,
      content: [{ text: "The ChatGPT plan's usage limit is reached." }],
    });
    expect(files.files.size).toBe(0);
  });

  it('says when the image could not be saved', async () => {
    const { tool, files } = setup(made);
    files.failWith = 'unavailable';
    await expect(tool.execute({ prompt: 'x' }, { callId: 'c1', scope: scope() })).rejects.toThrow(
      /made but could not be saved/,
    );
  });

  it('refuses without a ChatGPT account', async () => {
    const { tool } = setup(made, false);
    await expect(tool.execute({ prompt: 'x' }, { callId: 'c1', scope: scope() })).rejects.toBeInstanceOf(ToolError);
  });

  it('passes the turn’s stop on to the request', async () => {
    const stop = new AbortController();
    let signal: AbortSignal | undefined;
    const { tool } = setup(request => {
      signal = request.signal;
      stop.abort();
      return made();
    });
    await tool.execute({ prompt: 'x' }, { callId: 'c1', scope: scope(stop.signal) });
    expect(signal?.aborted).toBe(true);
  });

  it('has a step title', () => {
    expect(toolTitle('image_generate')).toBe('Make an image');
  });
});

describe('the workspace', () => {
  type Chat = { service: string; preset: 'chatgpt' | 'openai'; model: string };
  const workspace = (chat: Chat | undefined, signedIn: boolean) =>
    new Workspace({
      files: new MemoryWorkFiles(),
      stateDir: mkdtempSync(join(tmpdir(), 'mose-images-')),
      log: () => {},
      providers: {
        choiceOf: () => chat,
        chatgpt: { signedIn, session: signedOut() } as never,
      },
    });
  const names = (space: Workspace) => space.tools(() => {}).map(tool => tool.name);
  const chatgpt: Chat = { service: 'chatgpt', preset: 'chatgpt', model: 'gpt-test' };

  it('offers image_generate only while chat runs on a signed-in ChatGPT, on its chat model', () => {
    expect(names(workspace(chatgpt, true))).toContain('image_generate');
    expect(workspace(chatgpt, true).imageAccount()?.model).toBe('gpt-test');
    expect(names(workspace(chatgpt, false))).not.toContain('image_generate');
    const openai: Chat = { service: 's-1', preset: 'openai', model: 'gpt-test' };
    expect(names(workspace(openai, true))).not.toContain('image_generate');
    expect(names(workspace(undefined, true))).toEqual(['doc_write', 'doc_read', 'deck_write']);
  });
});
