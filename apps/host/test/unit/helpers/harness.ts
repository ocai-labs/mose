// A conversation over an in-memory (or file) transcript with a scripted model; every message to pages recorded.
import { MAIN, type ServerMessage, type TurnState } from '@mose/protocol';
import type { ToolSet } from 'ai';
import { z } from 'zod';
import { Conversation, type ConversationDeps } from '../../../src/chat/conversation.ts';
import { Conversations, type ConversationsDeps, type ConversationWiring } from '../../../src/chat/conversations.ts';
import { recoverConversation } from '../../../src/chat/recovery.ts';
import { TranscriptStore } from '../../../src/chat/transcript.ts';
import { Redactor } from '../../../src/shared/redact.ts';
import type { HostTool } from '../../../src/tools/host-tool.ts';
import { type Script, scriptedModel } from './scripted-model.ts';

export const SECRET = 'gw-secret-key-0123456789';

export function harness(
  script: Script[],
  options: { tools?: HostTool[]; serviceTools?: ToolSet; file?: string; store?: TranscriptStore } & Partial<
    Omit<ConversationDeps, 'tools' | 'store'>
  > = {},
) {
  const { tools, serviceTools, file, store: given, ...deps } = options;
  const db = given ?? new TranscriptStore(file ?? ':memory:');
  const store = db.forConversation(MAIN);
  // What Conversations does at startup for each conversation.
  const { restarted, queued } = recoverConversation(store);
  const sent: ServerMessage[] = [];
  const scripted = scriptedModel(script);
  const conversation = new Conversation({
    store,
    ...(restarted ? { restarted } : {}),
    emit: message => sent.push(message),
    redactor: new Redactor([SECRET]),
    model: () => ({ id: 'test/scripted', model: scripted.model, ...(serviceTools ? { tools: serviceTools } : {}) }),
    instructions: () => 'You are a test assistant.',
    tools: () => tools ?? [],
    contextBudget: 100_000,
    ...deps,
  });
  if (queued) conversation.restoreQueued(queued.turnId, queued.inputs);
  const turns = () => sent.filter((message): message is TurnState & { t: 'chat.turn' } => message.t === 'chat.turn');
  return { db, store, sent, conversation, scripted, turns, phases: () => turns().map(turn => turn.phase) };
}

/** Every conversation over one transcript (main and topics) with a scripted model; every broadcast recorded. */
export function conversationsHarness(
  script: Script[],
  options: {
    tools?: HostTool[];
    file?: string;
    store?: TranscriptStore;
    wiring?: (conversation: string) => Partial<ConversationWiring>;
    /** Also gets every broadcast (pages, in a test that has them). */
    onBroadcast?: (message: ServerMessage) => void;
  } & Partial<Omit<ConversationsDeps, 'store' | 'broadcast' | 'wiring'>> = {},
) {
  const { tools, file, store: given, wiring, onBroadcast, ...deps } = options;
  const store = given ?? new TranscriptStore(file ?? ':memory:');
  const sent: ServerMessage[] = [];
  const scripted = scriptedModel(script);
  const conversations = new Conversations({
    store,
    broadcast: message => {
      sent.push(message);
      onBroadcast?.(message);
    },
    maxTopicTurns: 3,
    log: () => {},
    wiring: conversation => ({
      redactor: new Redactor([SECRET]),
      model: () => ({ id: 'test/scripted', model: scripted.model }),
      instructions: () => 'You are a test assistant.',
      tools: () => tools ?? [],
      contextBudget: 100_000,
      ...wiring?.(conversation),
    }),
    ...deps,
  });
  const of = <T extends ServerMessage['t']>(t: T) =>
    sent.filter((m): m is Extract<ServerMessage, { t: T }> => m.t === t);
  return { store, sent, conversations, scripted, of, topics: () => of('chat.topics').at(-1)?.topics ?? [] };
}

/** A tool that runs until `release` resolves, or ends early when the user writes or stops. */
export function slowTool(name: string, release: Promise<unknown>, seen: { aborted?: string } = {}): HostTool {
  return {
    name,
    description: `Slow test tool ${name}`,
    inputSchema: z.object({ url: z.string().optional() }),
    execute: async (_input, { scope }) => {
      const userSignal = scope.userSignal();
      const ended = await Promise.race([
        release.then(() => undefined),
        new Promise<string>(resolve => {
          userSignal.addEventListener('abort', () => resolve('user'), { once: true });
          scope.signal.addEventListener('abort', () => resolve('stop'), { once: true });
        }),
      ]);
      if (ended) {
        seen.aborted = ended;
        return { success: false, content: [{ type: 'text', text: `ended by ${ended}` }], status: 'cancelled' };
      }
      return {
        success: true,
        content: [{ type: 'text', text: JSON.stringify({ title: 'Done page', url: 'https://example.com/a?token=x' }) }],
      };
    },
  };
}

/** A tool that answers at once. */
export function quickTool(name: string, text = 'quick result'): HostTool {
  return {
    name,
    description: `Quick test tool ${name}`,
    inputSchema: z.object({}).passthrough(),
    execute: async () => ({ success: true, content: [{ type: 'text', text }] }),
  };
}
