// A scripted language model (the AI SDK's MockLanguageModelV4): each model call plays the next step of the
// script. A step can wait on a gate before it finishes, so a test can act mid-turn.
import { MockLanguageModelV4 } from 'ai/test';

export interface ScriptStep {
  text?: string;
  tools?: { name: string; input: Record<string, unknown> }[];
  /** Resolved before the step's output is sent (the model "thinks" until then). */
  gate?: Promise<unknown>;
  /** Stream the text before waiting on the gate (a stop then cuts the step off mid-answer). */
  textFirst?: boolean;
  /** Throw instead of answering (a provider error). */
  error?: Error;
  /** The step ran into the output limit (finish reason `length`). */
  cutOff?: boolean;
  /** Text streamed delta by delta before anything else; a promise in it pauses the stream until it settles. */
  stream?: (string | Promise<unknown>)[];
  /** The model's own stream parts, in place of `text` and `tools` (a tool the service runs itself, a cited source). */
  parts?: any[];
}
export type Script = ScriptStep | ((call: { prompt: unknown[]; tools: string[]; toolChoice?: unknown }) => ScriptStep);

const usage = (input: number) => ({
  inputTokens: { total: input, noCache: input, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 5, text: 5, reasoning: undefined },
});

export interface ScriptedModel {
  model: MockLanguageModelV4;
  /** Each call's prompt, the tool names it was offered and the tool choice it was given. */
  calls: { prompt: any[]; tools: string[]; toolChoice?: { type: string } }[];
}

/** After the script runs out, every call answers "ok". */
export function scriptedModel(script: Script[]): ScriptedModel {
  const calls: ScriptedModel['calls'] = [];
  let index = 0;
  const model = new MockLanguageModelV4({
    provider: 'test',
    modelId: 'scripted',
    doStream: async options => {
      const call = {
        prompt: options.prompt as any[],
        tools: (options.tools ?? []).map(tool => tool.name),
        ...(options.toolChoice ? { toolChoice: options.toolChoice as { type: string } } : {}),
      };
      calls.push(call);
      const entry = script[index++] ?? { text: 'ok' };
      const step = typeof entry === 'function' ? entry(call) : entry;
      const early: any[] = [];
      const chunks: any[] = [...(step.parts ?? [])];
      if (step.text)
        (step.textFirst ? early : chunks).push(
          { type: 'text-start', id: 't' },
          { type: 'text-delta', id: 't', delta: step.text },
          { type: 'text-end', id: 't' },
        );
      for (const [n, tool] of (step.tools ?? []).entries())
        chunks.push({
          type: 'tool-call',
          toolCallId: `call-${calls.length}-${n}`,
          toolName: tool.name,
          input: JSON.stringify(tool.input),
        });
      chunks.push({
        type: 'finish',
        finishReason: { unified: finishReason(step), raw: undefined },
        usage: usage(100 * calls.length),
      });
      const signal = options.abortSignal;
      return {
        stream: new ReadableStream({
          async start(controller) {
            try {
              if (step.stream) await streamText(controller, step.stream);
              for (const chunk of early) controller.enqueue(chunk);
              if (step.gate) await untilGate(step.gate, signal);
              if (step.error) throw step.error;
              for (const chunk of chunks) controller.enqueue(chunk);
              controller.close();
            } catch (error) {
              controller.error(error);
            }
          },
        }),
      };
    },
  });
  return { model, calls };
}

const finishReason = (step: ScriptStep) => {
  if (step.cutOff) return 'length';
  return step.tools?.length ? 'tool-calls' : 'stop';
};

/** The gate's settling; rejects if the call is aborted first. */
function untilGate(gate: Promise<unknown>, signal: AbortSignal | undefined) {
  return Promise.race([
    gate,
    new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true })),
  ]);
}

/** Text delta by delta, pausing at each promise until it settles. */
async function streamText(controller: ReadableStreamDefaultController, parts: (string | Promise<unknown>)[]) {
  controller.enqueue({ type: 'text-start', id: 's' });
  for (const part of parts)
    if (typeof part === 'string') controller.enqueue({ type: 'text-delta', id: 's', delta: part });
    else await part;
  controller.enqueue({ type: 'text-end', id: 's' });
}

/** A promise with its resolve, for gates. */
export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => {
    resolve = done;
  });
  return { promise, resolve };
}

/** Waits until `check` holds (polling the event loop), or fails after `ms`. */
export async function until(check: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not reached in time');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

/** Text of a model prompt message's parts. */
export const promptText = (message: any): string =>
  typeof message.content === 'string'
    ? message.content
    : message.content.map((part: any) => part.text ?? part.toolName ?? '').join(' ');
