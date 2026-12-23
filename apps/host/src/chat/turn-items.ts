// The items one turn adds to the chat: the agent's streaming text, its step cards and its request cards (a request
// card still pending when the turn ends expires; requests/cards.ts). Each change is stored and
// sent to pages; streaming text is stored at most once a second and whole at the end of each text block, so a
// restart mid-stream keeps what was said. A page that opens the conversation mid-stream gets the live text (live()),
// not the stored one, so the deltas after its chat.reset continue it.
import {
  type ChatCite,
  type ChatItem,
  type ChatSource,
  MAX_SOURCES,
  type RequestItem,
  type ServerMessage,
} from '@mose/protocol';
import type { Redactor } from '../shared/redact.ts';
import type { StepCards } from '../tools/host-tool.ts';
import {
  dropEarlierThumbnails,
  finishPresentation,
  type StepOutcome,
  startPresentation,
} from '../tools/presentation.ts';
import { isQuiet } from '../tools/registry.ts';
import type { ConversationStore } from './transcript.ts';
import type { TextCite } from './turn-runner.ts';
import type { TurnTracker } from './turn-state.ts';

type AgentItem = Extract<ChatItem, { kind: 'agent' }>;
type ToolItem = Extract<ChatItem, { kind: 'tool' }>;

const STORE_EVERY_MS = 1000;

/** A cited page's URL as the chat may link it: http(s), no user or password, at most 2048 characters, without the
 * search's tracking tags (utm_source=openai). Unlike a step card's URL it keeps the rest of its query, which is often
 * what names the page (?id=…). */
function sourceUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return undefined;
    for (const key of [...url.searchParams.keys()]) if (key.startsWith('utm_')) url.searchParams.delete(key);
    return url.href.length <= 2048 ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** The UTF-16 offset in `text` of code point `points` (the service counts in code points), at most its length. */
function utf16Offset(text: string, points: number): number {
  let offset = 0;
  for (let point = 0; point < points && offset < text.length; point++)
    offset += text.codePointAt(offset)! > 0xffff ? 2 : 1;
  return offset;
}

export class TurnItems implements StepCards {
  readonly #turnId: string;
  readonly #store: ConversationStore;
  readonly #tracker: TurnTracker;
  readonly #emit: (message: ServerMessage) => void;
  readonly #redactor: Redactor;
  readonly #onAgentDone: (item: AgentItem) => void;
  #agent: AgentItem | undefined;
  #agentCount = 0;
  #storedAt = 0;
  /** Agent items of the step that runs now: their phase is known when it ends. */
  #stepAgents: AgentItem[] = [];
  /** The step that runs now has started a tool call: a turn cut off in it still had its text as commentary. */
  #stepCalledTools = false;
  /** How many of the step's agent items came before its last tool call: they were commentary, whatever it ends as
   * (a search the service runs itself ends its step with the answer, in the same step). */
  #stepNarrated = 0;
  /** The pages the step's text cites, by URL; they go on its last agent item when it ends (or the next one's). */
  #stepSources = new Map<string, ChatSource>();
  /** Where the step's agent items cite those pages (by URL, a UTF-16 offset into the item's text). */
  #stepCites = new Map<AgentItem, { url: string; at: number }[]>();
  #cards = new Map<string, ToolItem>();
  /** Calls of quiet tools (registry.ts) still running: no card, only the tracker's activity. */
  #quiet = new Set<string>();
  /** Request cards still waiting for the user's answer. */
  #requests = new Map<string, RequestItem>();
  /** This turn's step cards as last put, in the order they started (turnEnded tells Activity). */
  readonly #steps = new Map<string, ToolItem>();

  constructor(options: {
    turnId: string;
    store: ConversationStore;
    tracker: TurnTracker;
    emit: (message: ServerMessage) => void;
    redactor: Redactor;
    onAgentDone?: (item: AgentItem) => void;
  }) {
    this.#turnId = options.turnId;
    this.#store = options.store;
    this.#tracker = options.tracker;
    this.#emit = options.emit;
    this.#redactor = options.redactor;
    this.#onAgentDone = options.onAgentDone ?? (() => {});
  }

  #put(item: ChatItem) {
    this.#store.upsertItem(item);
    this.#emit({ t: 'chat.item', item });
    if (item.kind === 'tool' && item.turnId === this.#turnId) this.#steps.set(item.id, item);
  }

  /** The turn's step cards so far, in order, as the chat shows them. */
  steps(): ToolItem[] {
    return [...this.#steps.values()];
  }

  // Agent text -----------------------------------------------------------------------------------------------

  /** The agent item streaming now, with all its text so far. */
  live(): AgentItem | undefined {
    return this.#agent ? { ...this.#agent } : undefined;
  }

  textDelta(delta: string) {
    if (!this.#agent) {
      this.#agent = {
        id: `${this.#turnId}-a${++this.#agentCount}`,
        kind: 'agent',
        text: delta,
        done: false,
        at: new Date().toISOString(),
        turnId: this.#turnId,
      };
      this.#stepAgents.push(this.#agent);
      this.#storedAt = Date.now();
      this.#put(this.#agent);
      this.#tracker.answering(this.#agent.id, true);
      return;
    }
    this.#agent.text += delta;
    this.#emit({ t: 'chat.delta', id: this.#agent.id, delta });
    if (Date.now() - this.#storedAt >= STORE_EVERY_MS) {
      this.#storedAt = Date.now();
      this.#store.upsertItem(this.#agent);
    }
  }

  /** The text block ended; `cites` (the service's, by code point) are kept for the step's end, their pages as sources. */
  textEnd(cites?: readonly TextCite[]) {
    const agent = this.#agent;
    if (!agent) return;
    this.#agent = undefined;
    for (const { url, title, end } of cites ?? []) {
      this.source({ url, ...(title ? { title } : {}) });
      const safe = sourceUrl(url);
      if (!safe) continue;
      const at = utf16Offset(agent.text, Math.max(0, end));
      this.#stepCites.set(agent, [...(this.#stepCites.get(agent) ?? []), { url: safe, at }]);
    }
    agent.done = true;
    this.#put(agent);
    this.#tracker.answering(agent.id, false);
    this.#onAgentDone(agent);
  }

  /** Text followed by tool calls in the same step was commentary; the last step's is the answer. */
  stepEnded(toolCalls: boolean) {
    this.textEnd();
    this.#stepCalledTools = false;
    const agents = this.#stepAgents.splice(0);
    const narrated = this.#stepNarrated;
    this.#stepNarrated = 0;
    const cited = agents.at(-1);
    if (cited && this.#stepSources.size) {
      const urls = [...this.#stepSources.keys()];
      cited.sources = [...this.#stepSources.values()];
      this.#stepSources.clear();
      const cites: ChatCite[] = (this.#stepCites.get(cited) ?? []).flatMap(({ url, at }) => {
        const source = urls.indexOf(url);
        return source < 0 ? [] : [{ at, source }];
      });
      if (cites.length) cited.cites = cites;
    }
    this.#stepCites.clear();
    for (const [index, agent] of agents.entries()) {
      agent.phase = toolCalls || index < narrated ? 'commentary' : 'final_answer';
      this.#put(agent);
    }
  }

  /** A page the step's text cites: http(s) without credentials, each URL once, at most MAX_SOURCES. */
  source({ url, title }: ChatSource) {
    const safe = sourceUrl(url);
    if (!safe || this.#stepSources.has(safe) || this.#stepSources.size >= MAX_SOURCES) return;
    const name = title?.replace(/\s+/g, ' ').trim().slice(0, 200);
    this.#stepSources.set(safe, { url: safe, ...(name ? { title: name } : {}) });
  }

  // Step cards -----------------------------------------------------------------------------------------------

  #cardId = (callId: string) => `${this.#turnId}-t-${callId}`;

  start(callId: string, tool: string, input: unknown) {
    this.textEnd();
    this.#stepCalledTools = true;
    this.#stepNarrated = this.#stepAgents.length;
    this.#tracker.toolStarted(callId, tool);
    if (isQuiet(tool)) {
      this.#quiet.add(callId);
      return;
    }
    const item: ToolItem = {
      id: this.#cardId(callId),
      kind: 'tool',
      tool,
      done: false,
      turnId: this.#turnId,
      presentation: startPresentation(tool, input, this.#redactor),
    };
    this.#cards.set(callId, item);
    this.#put(item);
  }

  finish(callId: string, tool: string, outcome: StepOutcome & { success: boolean }) {
    if (this.#quiet.delete(callId)) {
      this.#tracker.toolEnded(callId);
      return;
    }
    const previous = this.#cards.get(callId);
    const item: ToolItem = {
      id: this.#cardId(callId),
      kind: 'tool',
      tool,
      done: true,
      turnId: this.#turnId,
      success: outcome.success,
      presentation: finishPresentation(previous?.presentation, outcome, this.#redactor),
    };
    this.#cards.delete(callId);
    this.#put(item);
    if (item.presentation?.thumbnail)
      for (const earlier of dropEarlierThumbnails(this.#store.page().items, item.id)) this.#put(earlier);
    this.#tracker.toolEnded(callId);
  }

  /** A call the SDK refused before it ran (invalid input): a card that says so. */
  rejected(callId: string, tool: string, message: string) {
    if (this.#cards.has(callId) || this.#quiet.has(callId)) return;
    this.start(callId, tool, undefined);
    this.finish(callId, tool, { success: false, status: 'error', text: message });
  }

  // Request cards ---------------------------------------------------------------------------------------------

  request(item: RequestItem) {
    if (item.status === 'pending') this.#requests.set(item.id, item);
    else this.#requests.delete(item.id);
    this.#put(item);
    const waiting = [...this.#requests.values()].at(-1);
    this.#tracker.request(waiting ? { itemId: waiting.id, type: waiting.type, text: waiting.text } : undefined);
  }

  /** The turn ended: whatever still runs or streams is closed, and a card still waiting expires. */
  close() {
    for (const item of [...this.#requests.values()]) this.request({ ...item, status: 'expired' });
    this.textEnd();
    for (const [callId, card] of this.#cards) {
      this.#put({ ...card, done: true, success: false, presentation: { ...card.presentation, status: 'cancelled' } });
      this.#tracker.toolEnded(callId);
    }
    this.#cards.clear();
    for (const callId of this.#quiet) this.#tracker.toolEnded(callId);
    this.#quiet.clear();
    // Stopped mid-step: text before the step's tool calls was still narration, not the answer.
    this.stepEnded(this.#stepCalledTools);
  }
}
