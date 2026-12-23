// One turn's call of the agent loop (turn-runner.ts) as a Conversation makes it: the window's frozen prompt and
// messages (or the whole history and deps.instructions()), the images and PDFs user messages point at read from /work
// (media.ts), the tools in the turn's scope (the browser's taken away while the browser waits for the user, those that
// act on the user's word left out of a turn the host started), and the loop's events turned into the turn's items,
// the tracker and storage.

import type { Experimental_Steering as Steering } from 'ai';
import type { UsageSource } from '../model/usage.ts';
import { tokenSize } from '../shared/tokens.ts';
import type { TurnScope } from '../tools/host-tool.ts';
import { usesBrowser } from '../tools/registry.ts';
import { userTurn } from '../tools/user-request.ts';
import { toolSet } from '../tools/wrapper.ts';
import type { ConversationDeps } from './conversation-deps.ts';
import { mediaResolver } from './media.ts';
import type { TurnItems } from './turn-items.ts';
import { runTurn, type TurnResult } from './turn-runner.ts';
import type { TurnTracker } from './turn-state.ts';
import { storeStep } from './turn-store.ts';
import type { TurnWindow } from './window.ts';

export interface TurnCall {
  deps: ConversationDeps;
  window: TurnWindow | undefined;
  tracker: TurnTracker;
  turn: { id: string; items: TurnItems; abort: AbortController; steering: Steering };
  scope: TurnScope;
  /** A model step finished: its input tokens, and how many messages fitToBudget left out. */
  stepped(inputTokens: number | undefined, droppedMessages: number): void;
}

/** Runs the turn's agent loop; whatever it throws ends the turn as failed. */
export async function callTurn({ deps, window, tracker, turn, scope, stepped }: TurnCall): Promise<TurnResult> {
  const { items } = turn;
  try {
    // A turn the host started runs on the background model (the user's turns, and any they wrote into, on chat's).
    const background = scope.origin ? deps.backgroundModel?.() : undefined;
    const choice = background || deps.model();
    if (!choice) throw new Error('No model is configured.');
    // Settings → Usage counts the turn's calls under the use whose model it runs on.
    const source: UsageSource = {
      use: background ? 'background' : 'chat',
      ...(choice.service ? { service: choice.service } : {}),
      model: choice.id,
    };
    // Tools that act only on the user's word are not offered in a turn the host started.
    const tools = deps.tools().filter(tool => !tool.userTurnsOnly || userTurn(scope));
    // The service's own tools (a ChatGPT plan's web_search) after the host's: a host tool keeps its name.
    const service = Object.keys(choice.tools ?? {}).filter(name => !tools.some(tool => tool.name === name));
    return await (deps.run ?? runTurn)({
      model: choice.model,
      instructions: window ? window.instructions() : deps.instructions(),
      tools: { ...Object.fromEntries(service.map(name => [name, choice.tools![name]!])), ...toolSet(tools, scope) },
      messages: window ? window.messages() : deps.store.messages(),
      contextBudget: tokenSize(deps.contextBudget),
      signal: turn.abort.signal,
      steering: turn.steering,
      activeTools: () =>
        deps.browserWaiting?.()
          ? [...tools.filter(tool => !usesBrowser(tool.name)).map(tool => tool.name), ...service]
          : undefined,
      ...(deps.maxSteps ? { maxSteps: deps.maxSteps } : {}),
      ...(deps.trace ? { trace: deps.trace } : {}),
      // The user's images and PDFs, read from /work once for the turn.
      ...(deps.media ? { resolveMedia: mediaResolver(deps.media, line => console.error(line)) } : {}),
      events: {
        stepStarted: () => tracker.started(),
        textDelta: delta => items.textDelta(delta),
        textEnd: cites => items.textEnd(cites),
        stepEnded: ({ toolCalls, inputTokens, droppedMessages, usage }) => {
          items.stepEnded(toolCalls);
          stepped(inputTokens, droppedMessages);
          if (usage) deps.modelUsed?.(turn.id, usage, source);
        },
        steered: () => {},
        toolRejected: (callId, tool, message) => items.rejected(callId, tool, message),
        serviceToolStarted: (callId, tool) => items.start(callId, tool, undefined),
        serviceToolEnded: (callId, tool, { failed }) =>
          items.finish(callId, tool, { success: !failed, status: failed ? 'error' : 'done' }),
        source: source => items.source(source),
        persist: messages => storeStep(deps.store, turn.id, messages),
      },
    });
  } catch (error) {
    return { outcome: 'failed', detail: error instanceof Error ? error.message : 'The turn failed.' };
  }
}
