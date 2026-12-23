// One turn of the agent loop: a ToolLoopAgent stream over the history, its parts turned into events for the
// conversation, and every finished step's messages handed over to be stored before the next step starts.
import {
  type Citation,
  experimental_createSteering,
  isStepCount,
  type LanguageModel,
  type ModelMessage,
  type Experimental_Steering as Steering,
  ToolChoiceViolationError,
  ToolLoopAgent,
  type ToolSet,
  type UserModelMessage,
} from 'ai';
import { type TokenUse, tokenUse } from '../model/usage.ts';
import { fitToBudget } from './context-budget.ts';

export const MAX_STEPS = 40;

/**
 * Rides on the last step's call (never stored): that step may not call tools, so a turn that reaches the limit still
 * ends with a reply instead of nothing (12-08 experiment: 12 of 68 messages got no reply at all).
 */
export const LAST_STEP_NOTE =
  '<context>This is the last step of this turn: you cannot call tools any more. Reply to the user now with what you ' +
  'found so far (with sources), what is still unchecked or where you got stuck, and what you would do next.</context>';

/**
 * The last step ran into the model's output limit (12-09 Gemma run: 5 of 34 messages looped until the cap and the
 * user got nothing, under a turn marked completed).
 */
export const CUT_OFF_SILENT = "The model's output ran past its limit and was cut off before it said anything";
export const CUT_OFF_REPLY = "The reply was cut off at the model's output limit";

export interface TurnEvents {
  /** A model call starts (the first one ends `preparing`). */
  stepStarted(): void;
  textDelta(delta: string): void;
  /** The text block ended; `cites`: where it cites pages, when the service says (offsets in code points, as it
   * counts them: the end of each cited span). */
  textEnd(cites?: TextCite[]): void;
  /**
   * A step finished; `toolCalls`: it called tools, so its text was commentary. `droppedMessages`: how many of the
   * oldest messages `fitToBudget` left out of this step's call (0 when everything fit). `usage`: the call's tokens.
   */
  stepEnded(info: {
    toolCalls: boolean;
    inputTokens: number | undefined;
    droppedMessages: number;
    usage?: TokenUse;
  }): void;
  /** A message sent mid-turn reached the model. */
  steered(id: string): void;
  /** A tool call that never ran (its input was invalid, or the tool is unknown). */
  toolRejected(callId: string, tool: string, message: string): void;
  /** A tool the service runs itself (ModelChoice.tools: web_search) started; it ends with its result, or failed. */
  serviceToolStarted?(callId: string, tool: string): void;
  serviceToolEnded?(callId: string, tool: string, result: { output: unknown; failed: boolean }): void;
  /** A page the step's text cites (the service's search found it). */
  source?(source: { url: string; title?: string }): void;
  /** Messages to store, in order: a step's steering messages, then its response. */
  persist(messages: ModelMessage[]): void;
}

/** A page a text block cites, and where: `end` is just after the cited words, in code points. */
export interface TextCite {
  url: string;
  title?: string;
  end: number;
}

export interface TurnRun {
  model: LanguageModel;
  instructions: string;
  tools: ToolSet;
  messages: ModelMessage[];
  contextBudget: number;
  signal: AbortSignal;
  steering: Steering;
  events: TurnEvents;
  /** Tools the model may call now (the browser's are taken away while it waits for the user). */
  activeTools(): string[] | undefined;
  maxSteps?: number;
  /** Ends the loop after the step that just finished (the browser agent: the browser waits for the user). */
  stop?(): boolean;
  /** The note the last step's call carries instead of LAST_STEP_NOTE. */
  lastStepNote?: string;
  /** The bug-report trace (trace.ts): the call, and each part of the model's stream. */
  trace?(kind: 'request' | 'model', frame: unknown): void;
  /** Reads the images and PDFs user messages point at (media.ts), before each model call. */
  resolveMedia?(messages: readonly ModelMessage[]): Promise<{ messages: ModelMessage[]; changed: boolean }>;
}

export interface TurnResult {
  outcome: 'completed' | 'interrupted' | 'failed';
  detail?: string;
}

export const createSteering = (): Steering => experimental_createSteering();

/** A short, host-worded reason from a model or network error (no request bodies, no keys). */
export function errorDetail(error: unknown): string {
  const value = error as { statusCode?: number; message?: string; name?: string } | undefined;
  const status = typeof value?.statusCode === 'number' ? ` (HTTP ${value.statusCode})` : '';
  const message = typeof value?.message === 'string' ? value.message.split('\n')[0]!.slice(0, 200) : 'unknown error';
  return `The model call failed${status}: ${message}`;
}

export async function runTurn(run: TurnRun): Promise<TurnResult> {
  const { events } = run;
  let stepText = '';
  // Steered messages by the step that received them; a stopped step is never stored, so they go with its text.
  const steered: { step: number; message: UserModelMessage }[] = [];
  let storedStep = -1;
  let error: unknown;
  let stoppedBy: string | undefined;
  // By step number, set before each model call; the stream may lag behind the loop, so finished steps are counted.
  const dropped: number[] = [];
  let finishedSteps = 0;
  const maxSteps = run.maxSteps ?? MAX_STEPS;
  let wrappedUp = false;
  // Whether the current step has said anything, and how the last finished step ended.
  let stepSaid = false;
  let cutOff: 'silent' | 'reply' | undefined;
  const agent = new ToolLoopAgent({
    model: run.model,
    instructions: run.instructions,
    tools: run.tools,
    stopWhen: run.stop ? [isStepCount(maxSteps), () => run.stop?.() === true] : isStepCount(maxSteps),
    toolCallConcurrency: 1,
    prepareStep: async ({ messages, stepNumber }) => {
      const fitted = fitToBudget(messages, run.contextBudget);
      dropped[stepNumber] = fitted.droppedMessages;
      const last = maxSteps > 1 && stepNumber === maxSteps - 1;
      if (last) wrappedUp = true;
      const kept = fitted.trimmedOutputs || fitted.droppedMessages ? fitted.messages : undefined;
      const note = last ? (run.lastStepNote ?? LAST_STEP_NOTE) : undefined;
      const sent = await withMedia(kept ?? messages, run.resolveMedia);
      return stepSettings(sent.messages, kept !== undefined || sent.changed, note, run.activeTools());
    },
    onStepEnd: step => {
      stepText = '';
      storedStep = step.stepNumber;
      events.persist([...(step.experimental_steeringMessages ?? []), ...step.response.messages]);
    },
    onError: () => {},
  });
  const stream = await agent.stream({
    messages: run.messages,
    abortSignal: run.signal,
    experimental_steering: run.steering,
  });
  run.trace?.('request', {
    model: typeof run.model === 'string' ? run.model : run.model.modelId,
    messages: run.messages.length,
    tools: Object.keys(run.tools),
  });
  try {
    for await (const part of stream.fullStream) {
      run.trace?.('model', part);
      switch (part.type) {
        case 'start-step':
          stepSaid = false;
          events.stepStarted();
          break;
        case 'text-delta':
          if (part.text) {
            stepSaid ||= part.text.trim() !== '';
            stepText += part.text;
            events.textDelta(part.text);
          }
          break;
        case 'text-end':
          events.textEnd(textCites(part.citations));
          break;
        case 'finish-step':
          cutOff = cutOffOf(part.finishReason, stepSaid);
          events.stepEnded({
            toolCalls: part.finishReason === 'tool-calls',
            inputTokens: part.usage.inputTokens,
            droppedMessages: dropped[finishedSteps] ?? 0,
            usage: tokenUse(part.usage),
          });
          finishedSteps++;
          break;
        case 'steering-message':
          steered.push({ step: part.stepNumber, message: part.message });
          events.steered(part.id);
          break;
        case 'tool-call':
          // The host's tools report through the wrapper; the service's own have no wrapper to.
          if (part.providerExecuted) events.serviceToolStarted?.(part.toolCallId, part.toolName);
          break;
        case 'tool-result':
          if (part.providerExecuted)
            events.serviceToolEnded?.(part.toolCallId, part.toolName, { output: part.output, failed: false });
          break;
        case 'tool-error':
          if (part.providerExecuted)
            events.serviceToolEnded?.(part.toolCallId, part.toolName, { output: undefined, failed: true });
          // A call that ran reports through the wrapper; one rejected before running gets its card here.
          else events.toolRejected(part.toolCallId, part.toolName, errorText(part.error));
          break;
        case 'source':
          if (part.sourceType === 'url')
            events.source?.({ url: part.url, ...(part.title ? { title: part.title } : {}) });
          break;
        case 'finish':
          stoppedBy = part.stoppedBy;
          break;
        case 'error':
          error ??= part.error;
          break;
      }
    }
  } catch (thrown) {
    error ??= thrown;
  }
  return turnEnd({ aborted: run.signal.aborted, error, stoppedBy, wrappedUp, cutOff }, () => {
    // What the model said in a step that never finished stays in its history, after the messages it answers.
    if (stepText.trim())
      events.persist([
        ...steered.filter(item => item.step > storedStep).map(item => item.message),
        { role: 'assistant', content: stepText },
      ]);
  });
}

/** How the turn ended; `keepUnfinished` stores the text of a step that never finished. */
function turnEnd(
  end: {
    aborted: boolean;
    error: unknown;
    stoppedBy: string | undefined;
    wrappedUp: boolean;
    cutOff: 'silent' | 'reply' | undefined;
  },
  keepUnfinished: () => void,
): TurnResult {
  // A model that calls tools on the last step anyway: the SDK refuses the step, and the turn ends as it used to.
  const refusedLast = end.wrappedUp && ToolChoiceViolationError.isInstance(end.error);
  if (end.aborted || refusedLast) keepUnfinished();
  if (end.aborted) return { outcome: 'interrupted' };
  if (end.error && !refusedLast) return { outcome: 'failed', detail: errorDetail(end.error) };
  // A cut-off step that said nothing leaves the user with no reply: that is a failure, with a notice that says why.
  if (end.cutOff === 'silent' && !refusedLast) return { outcome: 'failed', detail: CUT_OFF_SILENT };
  if (end.cutOff === 'reply' && !refusedLast) return { outcome: 'completed', detail: CUT_OFF_REPLY };
  if (refusedLast || end.stoppedBy === 'stop-condition')
    return { outcome: 'completed', detail: 'Stopped after the step limit' };
  if (end.wrappedUp) return { outcome: 'completed', detail: 'Reached the step limit and replied with what it had' };
  return { outcome: 'completed' };
}

/**
 * One step's call: the fitted messages when they changed, the tools on offer, and on the last step (`lastNote`) the
 * note and no tool calls. The last step keeps the tool definitions, so the cached prefix stays the same.
 */
function stepSettings(
  messages: ModelMessage[],
  changed: boolean,
  lastNote: string | undefined,
  active: string[] | undefined,
) {
  const note = (text: string): UserModelMessage => ({ role: 'user', content: [{ type: 'text', text }] });
  return {
    ...(lastNote !== undefined ? { messages: [...messages, note(lastNote)] } : changed ? { messages } : {}),
    ...(active ? { activeTools: active } : {}),
    ...(lastNote !== undefined ? { toolChoice: 'none' as const } : {}),
  };
}

/**
 * The step's messages with the files user messages point at read in (media.ts). They are read after fitting, so only
 * what is sent is read; the bytes then carry on to later steps.
 */
async function withMedia(messages: ModelMessage[], resolve: TurnRun['resolveMedia']) {
  return resolve ? await resolve(messages) : { messages, changed: false };
}

/** Whether a finished step ran into the output limit, and if so whether it had said anything first. */
function cutOffOf(finishReason: string, said: boolean): 'silent' | 'reply' | undefined {
  if (finishReason !== 'length') return undefined;
  return said ? 'reply' : 'silent';
}

/** The url citations of a text block that say where they are; undefined when none do. */
function textCites(citations: readonly Citation[] | undefined): TextCite[] | undefined {
  const cites = (citations ?? []).flatMap(({ source, endIndex }) =>
    source.sourceType === 'url' && typeof endIndex === 'number'
      ? [{ url: source.url, ...(source.title ? { title: source.title } : {}), end: endIndex }]
      : [],
  );
  return cites.length ? cites : undefined;
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split('\n')[0]!.slice(0, 300) || 'The tool call was rejected';
}
