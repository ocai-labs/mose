// One conversation's view of transcript.ts (main or a topic): every call goes through the TranscriptStore with this
// conversation's id.
import type { ChatItem, TurnOutcome } from '@mose/protocol';
import type { ModelMessage } from 'ai';
import { PAGE, type PendingInput, type TranscriptStore, type TurnRecord } from './transcript.ts';

/** One conversation's rows; every call goes through the TranscriptStore (so a test can replace one of its methods). */
export class ConversationStore {
  readonly #store: TranscriptStore;
  readonly id: string;

  constructor(store: TranscriptStore, id: string) {
    this.#store = store;
    this.id = id;
  }

  transaction<T>(run: () => T): T {
    return this.#store.transaction(run);
  }
  upsertItem(item: ChatItem): void {
    this.#store.upsertItem(this.id, item);
  }
  item(id: string): ChatItem | undefined {
    return this.#store.item(this.id, id);
  }
  /** The item is in this conversation (a run's header still there after a restart: its turn really began). */
  hasItem(id: string): boolean {
    return this.#store.hasItem(this.id, id);
  }
  /** Deletes these items (notices a dropped host turn posted). */
  deleteItems(ids: readonly string[]): void {
    this.#store.deleteItems(this.id, ids);
  }
  /** The newest page, or the page just before `before`; oldest first. */
  page(before?: string, limit = PAGE): { items: ChatItem[]; more: boolean } {
    return this.#store.page(this.id, before, limit);
  }
  /** Items of a turn that never finished (a host restart), request cards still waiting included: closed on recovery. */
  openItems(): Extract<ChatItem, { kind: 'agent' | 'tool' | 'request' }>[] {
    return this.#store.openItems(this.id);
  }
  appendMessages(turnId: string | undefined, messages: ModelMessage[]): void {
    this.#store.appendMessages(this.id, turnId, messages);
  }
  messages(): ModelMessage[] {
    return this.#store.messages(this.id);
  }
  /** Model messages from `seq` on (inclusive), oldest first: a window's messages from its start. */
  messagesFrom(seq: number): ModelMessage[] {
    return this.#store.messagesFrom(this.id, seq);
  }
  /** The seq of the newest model message; 0 when there is none. */
  lastMessageSeq(): number {
    return this.#store.lastMessageSeq(this.id);
  }
  /** Chat items stored after `seq` (exclusive), oldest first, with their seq. */
  itemsAfter(seq: number): { seq: number; item: ChatItem }[] {
    return this.#store.itemsAfter(this.id, seq);
  }
  /** Where an item sits in the history (its seq), if it is in this conversation. */
  itemSeq(id: string): number | undefined {
    return this.#store.itemSeq(this.id, id);
  }
  /** Moves these items below every other one (call it inside a transaction): pages show them there from now on. */
  moveItemsToEnd(ids: readonly string[]): void {
    this.#store.moveItemsToEnd(this.id, ids);
  }
  beginTurn(id: string, at?: Date): void {
    this.#store.beginTurn(this.id, id, at);
  }
  endTurn(id: string, outcome: TurnOutcome, detail?: string, at?: Date): void {
    this.#store.endTurn(id, outcome, detail, at);
  }
  hasTurn(id: string): boolean {
    return this.#store.hasTurn(id);
  }
  /** Deletes the turn's model messages, chat items and record (its own transaction). */
  deleteTurn(turnId: string): void {
    this.#store.deleteTurn(this.id, turnId);
  }
  /** A browser tool ran in the turn (what it produced is untrusted). */
  markBrowserUsed(turnId: string): void {
    this.#store.markBrowserUsed(turnId);
  }
  /** The ids of this conversation's turns that used the browser. */
  browserTurns(): Set<string> {
    return this.#store.browserTurns(this.id);
  }
  runningTurns(): string[] {
    return this.#store.runningTurns(this.id);
  }
  lastTurn(): TurnRecord | undefined {
    return this.#store.lastTurn(this.id);
  }
  addPending(input: PendingInput): void {
    this.#store.addPending(this.id, input);
  }
  removePending(id: string): void {
    this.#store.removePending(id);
  }
  pending(): PendingInput[] {
    return this.#store.pending(this.id);
  }
  getMeta(key: string): string | undefined {
    return this.#store.getMeta(this.id, key);
  }
  setMeta(key: string, value: string | undefined): void {
    this.#store.setMeta(this.id, key, value);
  }
  /** A meta value stored as JSON; undefined when absent. The caller checks its shape. */
  getJson<T>(key: string): T | undefined {
    const value = this.getMeta(key);
    return value === undefined ? undefined : (JSON.parse(value) as T);
  }
  /** Stores a meta value as JSON; undefined deletes it. */
  setJson(key: string, value: unknown): void {
    this.setMeta(key, value === undefined ? undefined : JSON.stringify(value));
  }
}
