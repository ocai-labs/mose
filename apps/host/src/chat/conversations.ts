// Every conversation the host runs: the main chat (always there, never deleted) and the topics the user opens, with
// the + or by telling the agent to (openTopic, topic_open).
// - Startup: each conversation's restart clean-up runs once (recovery.ts), then its Conversation is made.
// - Events to pages carry the conversation id, except main's (packages/protocol MAIN).
// - Each conversation runs one turn at a time with its own queue; outside main at most `maxTopicTurns` turns run at
//   once, and a turn past that waits (durably, in its conversation's pending inputs) for a slot, first come first.
//   A turn still waiting when the host stopped waits again after the restart.
// - A topic is unread once something lands in it the user has not seen: an answer, a failed turn, a turn a restart
//   cut off, an item the host posted (a reminder). Each of those, and every message, moves it up the list. A host
//   turn's answer lands only once it is kept (a dropped scheduled run leaves no trace).
// - The user has seen a topic when they open it (markRead) or send a message into it (chat.send, and topic.create's
//   first message): `seen` tells the feed (its pending entries there need no review).
// - The topic list (chat.topics) is sent again whenever what it shows changes: title, unread, busy, the browser
//   waiting there, status, activity, pin, archive, a topic created or deleted.
// - A topic's status: archived; needs_user while it waits for the user (a question card, the browser); running while
//   a turn runs or waits for a slot; else how its last turn ended (done, blocked when stopped, failed), idle before.
import { randomUUID } from 'node:crypto';
import { isMain, MAIN, type ServerMessage, type Topic, type TopicStatus } from '@mose/protocol';
import type { ObjectCaller } from '../model/object.ts';
import { Conversation, type ConversationDeps, InputError } from './conversation.ts';
import { recoverConversation } from './recovery.ts';
import { cleanTitle, generateTitle } from './topic-title.ts';
import type { TraceRecorder } from './trace.ts';
import type { ConversationRecord, TranscriptStore } from './transcript.ts';

/** What every conversation shares; the per-conversation hooks are built for its id. */
export type ConversationWiring = Omit<
  ConversationDeps,
  'store' | 'emit' | 'restarted' | 'slot' | 'slotFreed' | 'waitChanged' | 'outcome'
>;

export interface ConversationsDeps {
  store: TranscriptStore;
  /** To every page. */
  broadcast(message: ServerMessage): void;
  wiring(conversation: string): ConversationWiring;
  /** Turns that may run at once outside main (MOSE_MAX_TOPIC_TURNS). */
  maxTopicTurns: number;
  /** The hidden call that names a topic after its first turn. */
  objects?: ObjectCaller;
  /** What each conversation's model said and what the pages were told, for a bug report (MOSE_TRACE_DIR). */
  trace?: TraceRecorder;
  /** A topic was deleted: whatever else holds its id lets go (the browser). */
  forgotten?(conversation: string): void;
  /** The user saw a topic: they opened it (markRead) or sent a message into it. Not called for main. */
  seen?(conversation: string): void;
  /** A topic's title changed: it was named after its first turn, or the user renamed it (the feed's rows show it). */
  renamed?(conversation: string): void;
  log(line: string): void;
}

export interface TopicChange {
  title?: string;
  pinned?: boolean;
  archived?: boolean;
}

type ChatEvent = Extract<
  ServerMessage,
  { t: 'chat.item' | 'chat.delta' | 'chat.turn' | 'chat.reset' | 'chat.older' | 'chat.context' }
>;

/** The event as pages get it: stamped with its conversation unless that is main. */
export function stamp<M extends ChatEvent>(message: M, conversation: string): M {
  return isMain(conversation) ? message : { ...message, conversation };
}

export class Conversations {
  readonly #deps: ConversationsDeps;
  readonly #all = new Map<string, Conversation>();
  /** Topic turns running now, and the turns waiting for one to end (each says whether it took the slot). */
  #running = 0;
  #waiting: { start(): boolean }[] = [];
  /** Topics whose title call has been made in this process. */
  #titling = new Set<string>();
  #lastTopics = '';
  readonly #abort = new AbortController();

  constructor(deps: ConversationsDeps) {
    this.#deps = deps;
    for (const record of deps.store.conversations()) this.#open(record.id, true);
  }

  get main(): Conversation {
    return this.#all.get(MAIN)!;
  }

  /** The conversation a message names (absent or MAIN: the main chat). */
  get(conversation: string | undefined): Conversation | undefined {
    return this.#all.get(isMain(conversation) ? MAIN : conversation!);
  }

  all(): Conversation[] {
    return [...this.#all.values()];
  }

  /** Every topic, archived ones included, newest activity first. */
  topics(): Topic[] {
    return this.#deps.store
      .conversations()
      .filter(record => record.kind === 'topic')
      .map(record => this.#topic(record))
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
  }

  /** A new topic, titled by its first message; the caller sends that message into it. */
  createTopic(text: string): Conversation {
    const title = cleanTitle(text);
    if (!title) throw new InputError('The message is empty.');
    if (!this.#deps.wiring(MAIN).model())
      throw new InputError('No model is configured, so the agent cannot answer yet.');
    const id = randomUUID();
    this.#deps.store.createTopic(id, title);
    const conversation = this.#open(id, false);
    this.topicsChanged();
    return conversation;
  }

  /** A topic the agent opened at the user's word (topic_open): its title is the agent's, so it is not named again
   * after the first turn (the user may still rename it); the caller sends its first message into it. */
  openTopic(title: string): Conversation {
    const conversation = this.createTopic(title);
    this.#deps.store.updateConversation(conversation.id, { titleSource: 'generated' });
    return conversation;
  }

  updateTopic(id: string, change: TopicChange): void {
    const record = this.#topicRecord(id);
    const title = change.title === undefined ? undefined : cleanTitle(change.title);
    if (title === '') throw new InputError('The title is empty.');
    this.#deps.store.updateConversation(record.id, {
      ...(title !== undefined ? { title, titleSource: 'user' as const } : {}),
      ...(change.pinned !== undefined ? { pinned: change.pinned } : {}),
      ...(change.archived !== undefined ? { archived: change.archived } : {}),
    });
    if (title !== undefined) this.#deps.renamed?.(record.id);
    this.topicsChanged();
  }

  /** A topic and its history; its turn is stopped first (and it is never named after that turn). */
  async deleteTopic(id: string): Promise<void> {
    const record = this.#topicRecord(id);
    const conversation = this.#all.get(record.id);
    this.#all.delete(record.id);
    this.#titling.delete(record.id);
    await conversation?.close();
    this.#deps.forgotten?.(record.id);
    this.#deps.store.deleteConversation(record.id);
    this.topicsChanged();
  }

  /** The user has the topic open: it is seen, and no longer unread. */
  markRead(id: string): void {
    const record = this.#topicRecord(id);
    this.#seen(record.id);
    if (!record.unread) return;
    this.#deps.store.updateConversation(record.id, { unread: false });
    this.topicsChanged();
  }

  /** Sends chat.topics when what it shows changed since the last one. */
  topicsChanged(): void {
    const topics = this.topics();
    const json = JSON.stringify(topics);
    if (json === this.#lastTopics) return;
    this.#lastTopics = json;
    this.#deps.broadcast({ t: 'chat.topics', topics });
  }

  /** Resolves once no conversation runs or waits for a turn. */
  async idle(): Promise<void> {
    while (this.all().some(conversation => conversation.busy))
      await Promise.all(this.all().map(conversation => conversation.idle()));
  }

  async close(): Promise<void> {
    this.#abort.abort();
    this.#waiting = [];
    await Promise.all(this.all().map(conversation => conversation.close()));
  }

  // ------------------------------------------------------------------------------------------------------------

  #topicRecord(id: string): ConversationRecord {
    const record = isMain(id) ? undefined : this.#deps.store.conversation(id);
    if (record?.kind !== 'topic')
      throw new InputError(isMain(id) ? 'The main chat cannot be changed that way.' : 'There is no such topic.');
    return record;
  }

  #topic(record: ConversationRecord): Topic {
    const conversation = this.#all.get(record.id);
    return {
      id: record.id,
      title: record.title,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      pinned: record.pinned,
      archived: record.archived,
      unread: record.unread,
      busy: conversation?.busy ?? false,
      waiting: conversation?.waiting ?? false,
      status: topicStatus(record, conversation),
    };
  }

  #open(id: string, recover: boolean): Conversation {
    const store = this.#deps.store.forConversation(id);
    const recovered = recover ? recoverConversation(store) : { restarted: false };
    const wiring = this.#deps.wiring(id);
    const topic = !isMain(id);
    const trace = this.#deps.trace;
    const conversation = new Conversation({
      ...wiring,
      store,
      ...(recovered.restarted ? { restarted: true } : {}),
      ...(trace ? { trace: (kind: 'request' | 'model', frame: unknown) => trace.record(kind, id, frame) } : {}),
      emit: message => {
        // A reset's history is in the transcript already: the trace keeps which items it held.
        trace?.record(
          'event',
          id,
          message.t === 'chat.reset'
            ? { ...message, items: message.items.map(({ id, kind }) => ({ id, kind })) }
            : message,
        );
        this.#deps.broadcast(stamp(message as ChatEvent, id));
        if (topic && message.t === 'chat.turn') this.topicsChanged();
      },
      ...(topic
        ? {
            slot: (start: () => boolean) => this.#slot(start),
            slotFreed: () => this.#slotFreed(),
            waitChanged: () => this.topicsChanged(),
            outcome: outcome => {
              if (outcome === 'failed') this.landed(id, { unread: true });
            },
          }
        : {}),
      messageDone: item => {
        wiring.messageDone?.(item);
        if (!topic) return;
        // A user message is reported as it is shown: the one place both chat.send and topic.create pass.
        if (item.kind === 'user') this.#seen(id);
        this.landed(id, { unread: item.kind === 'agent' });
      },
      posted: item => {
        wiring.posted?.(item);
        if (topic) this.landed(id, { unread: true });
      },
      turnEnded: (turnId, info) => {
        wiring.turnEnded?.(turnId, info);
        if (topic && !info.dropped) this.#nameAfterFirstTurn(id);
      },
    });
    this.#all.set(id, conversation);
    // A turn cut off by the restart is news the user has not seen.
    if (topic && recovered.restarted) this.landed(id, { unread: true });
    if (recovered.droppedHost)
      this.#deps.log(`[chat] a host turn (${recovered.droppedHost.kind}) waiting in ${id} was dropped at the restart`);
    if (recovered.queued) {
      try {
        conversation.restoreQueued(recovered.queued.turnId, recovered.queued.inputs);
      } catch (error) {
        this.#deps.log(
          `[chat] restoring a queued turn failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return conversation;
  }

  #seen(id: string) {
    try {
      this.#deps.seen?.(id);
    } catch (error) {
      this.#deps.log(`[chat] marking a topic seen failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** true: the turn may start now; else the function that takes it out of the line. */
  #slot(start: () => boolean): true | (() => void) {
    if (this.#running < this.#deps.maxTopicTurns) {
      this.#running++;
      return true;
    }
    const entry = { start };
    this.#waiting.push(entry);
    return () => {
      this.#waiting = this.#waiting.filter(item => item !== entry);
    };
  }

  #slotFreed() {
    this.#running = Math.max(0, this.#running - 1);
    while (this.#waiting.length && this.#running < this.#deps.maxTopicTurns) {
      const entry = this.#waiting.shift()!;
      this.#running++;
      if (!entry.start()) this.#running--;
    }
  }

  /** Something landed in a conversation: a topic moves up the list, and `unread` marks it until the user opens it. */
  landed(id: string, { unread }: { unread: boolean }): void {
    if (!this.#all.has(id)) return;
    this.#deps.store.updateConversation(id, {
      updatedAt: new Date().toISOString(),
      ...(unread && !isMain(id) ? { unread: true } : {}),
    });
    this.topicsChanged();
  }

  #nameAfterFirstTurn(id: string) {
    const objects = this.#deps.objects;
    // A topic being deleted (already out of #all) is not named.
    if (!objects || !this.#all.has(id) || this.#titling.has(id)) return;
    if (this.#deps.store.conversation(id)?.titleSource !== 'message') return;
    this.#titling.add(id);
    const items = this.#deps.store.forConversation(id).page().items;
    void generateTitle(objects, items, this.#abort.signal)
      .then(title => {
        const record = this.#deps.store.conversation(id);
        // The user renamed it meanwhile, or it was deleted: their choice stands.
        if (!title || !record || record.titleSource !== 'message' || this.#abort.signal.aborted) return;
        this.#deps.store.updateConversation(id, { title, titleSource: 'generated' });
        this.#deps.renamed?.(id);
        this.topicsChanged();
      })
      .catch((error: unknown) =>
        this.#deps.log(`[chat] naming a topic failed: ${error instanceof Error ? error.message : String(error)}`),
      );
  }
}

/** Where a topic stands (TopicStatusSchema): archived, waiting for the user, running, else how its last turn ended. */
export function topicStatus(record: ConversationRecord, conversation: Conversation | undefined): TopicStatus {
  if (record.archived) return 'archived';
  if (!conversation) return 'idle';
  if (conversation.waiting || conversation.turn.pending) return 'needs_user';
  if (conversation.busy) return 'running';
  switch (conversation.turn.last?.outcome) {
    case 'completed':
      return 'done';
    case 'interrupted':
      return 'blocked';
    case 'failed':
      return 'failed';
    default:
      return 'idle';
  }
}
