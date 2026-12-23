// A turn the host starts itself (host-turn.ts), as Conversation keeps it while it waits and runs: its origin, what
// its hidden input consumed, what it changed that a drop takes back (the context meter, the window's usage, the
// notices and document cards posted while it ran), the agent messages it said (held from messageDone until keep() decides), and its
// result. Also the host notes: lines the host keeps in the conversation's meta (a reminder went off…) until the next
// turn's first input carries them, one <context> line each; with a key only the newest per key is kept, and at most
// MAX_HOST_NOTES in all (the newest).
import type { ChatItem, ContextUse, ServerMessage, TurnOutcome } from '@mose/protocol';
import { withoutBreaks } from '@mose/protocol/reply-breaks';
import type { UserModelMessage } from 'ai';
import type { HostTurnRequest, HostTurnResult, TurnOrigin } from './host-turn.ts';
import type { ConversationStore } from './transcript.ts';
import type { TurnNote } from './turn-input.ts';
import { type Input, storeInputs } from './turn-store.ts';
import type { WindowUsage } from './window.ts';

type AgentItem = Extract<ChatItem, { kind: 'agent' }>;

export interface HostRun {
  readonly origin: TurnOrigin;
  readonly header: ChatItem | undefined;
  readonly keep: HostTurnRequest['keep'];
  /** A hand-back's continuation of a host turn nobody wrote into (with that turn's origin and keep). */
  readonly continued: boolean;
  /** The user wrote into the turn: it is theirs too (a waiting one becomes a user turn), and is never dropped. */
  userJoined: boolean;
  /**
   * What its input consumed, given back if it is dropped: the host notes (taken when it really starts), and how the
   * previous turn ended.
   */
  notes: readonly HostNote[];
  readonly note: TurnNote | undefined;
  /** The context use and the window's usage before it ran, restored if it is dropped. */
  contextBefore?: ContextUse | undefined;
  windowBefore?: WindowUsage | undefined;
  /**
   * Ids of the notices and document cards posted while it ran (nobody had written into it): deleted with it if it is
   * dropped.
   */
  readonly posted: string[];
  /** Ids of the agent messages it said, in order. */
  readonly said: string[];
  /** Set once it ended (settled once). */
  result?: HostTurnResult;
  resolve(result: HostTurnResult): void;
}

export function hostRun(
  request: HostTurnRequest,
  consumed: { note: TurnNote | undefined; continued?: boolean },
): { run: HostRun; done: Promise<HostTurnResult> } {
  let resolve!: (result: HostTurnResult) => void;
  const done = new Promise<HostTurnResult>(settle => {
    resolve = settle;
  });
  const run: HostRun = {
    origin: request.origin,
    header: request.header,
    keep: request.keep,
    continued: consumed.continued === true,
    userJoined: false,
    notes: [],
    note: consumed.note,
    posted: [],
    said: [],
    resolve,
  };
  return { run, done };
}

/**
 * An item posted for the running turn (`turnId`) is that turn's when the host started it and nobody wrote into it:
 * deleted if it is dropped. True when held.
 */
export function holdPosted(
  running: { id: string; host: HostRun | undefined } | undefined,
  item: string,
  turnId: string | undefined,
): boolean {
  const run = turnId !== undefined && running?.id === turnId ? running.host : undefined;
  if (!run || run.userJoined) return false;
  run.posted.push(item);
  return true;
}

/** Who the turn belongs to: the host's until the user writes into it (read live: it changes when they do). */
export const startedByOf = (run: HostRun | undefined): 'user' | 'host' => (run && !run.userJoined ? 'host' : 'user');

/** What started the turn, until the user writes into it (then it is theirs, with no origin). */
export const originOf = (run: HostRun | undefined): TurnOrigin | undefined =>
  run && !run.userJoined ? run.origin : undefined;

/**
 * The header item goes to pages as the turn is accepted (also when it then waits for a slot or the window, so a
 * message the user sends meanwhile lands below it), stamped with the turn it heads (the caller cannot know the turn
 * id when it builds it; deleteTurn takes it with a dropped turn).
 */
export function showHeader(
  run: HostRun,
  turnId: string,
  store: ConversationStore,
  emit: (message: ServerMessage) => void,
): void {
  const { header } = run;
  if (!header) return;
  const item = 'turnId' in header ? ({ ...header, turnId } as ChatItem) : header;
  store.upsertItem(item);
  emit({ t: 'chat.item', item });
}

/**
 * A host turn that never started, which nobody wrote into, is stopped: its pending inputs and its header go (it never
 * ran; its host notes were never taken), and it ends as interrupted and dropped.
 */
export function dropWaitingHostRun(
  store: ConversationStore,
  run: HostRun,
  turnId: string,
  inputs: readonly Input[],
): void {
  try {
    store.transaction(() => {
      for (const input of inputs) store.removePending(input.id);
    });
    store.deleteTurn(turnId);
  } catch (error) {
    console.error('[chat] dropping a waiting host turn failed:', error);
  }
  run.result = {
    turnId,
    outcome: 'interrupted',
    answer: '',
    userJoined: false,
    dropped: true,
    ...(run.continued ? { continued: true as const } : {}),
  };
}

/** The turn's final answer: its last agent message, when that message is the answer (not commentary before tools), with
 * its message breaks as paragraph breaks (packages/protocol reply-breaks.ts). */
export function turnAnswer(store: ConversationStore, said: readonly string[]): string {
  const last = said.at(-1);
  const item = last === undefined ? undefined : store.item(last);
  return item?.kind === 'agent' && item.phase !== 'commentary' ? withoutBreaks(item.text) : '';
}

/** keep() says false (and the user did not write into the turn); a keep that throws keeps the turn. */
function shouldDrop(run: HostRun, result: HostTurnResult): boolean {
  if (run.userJoined || !run.keep) return false;
  try {
    return !run.keep(result);
  } catch (error) {
    console.error('[chat] deciding whether to keep a host turn failed:', error);
    return false;
  }
}

/**
 * The host turn ended (once): its result, with the answer, and keep() decides. A dropped turn's messages and items
 * (the notices and cards posted while it ran included) are deleted and what its input took is given back (the host notes here,
 * the rest by `giveBack`); a kept turn's agent messages are reported now. Returns `dropped`.
 */
export function settleHostRun(
  run: HostRun,
  turnId: string,
  { outcome, detail }: { outcome: TurnOutcome; detail?: string | undefined },
  o: { store: ConversationStore; report(item: AgentItem): void; giveBack(): void },
): boolean {
  if (run.result) return run.result.dropped;
  const result = {
    turnId,
    outcome,
    ...(detail ? { detail } : {}),
    answer: '',
    userJoined: run.userJoined,
    ...(run.continued ? { continued: true as const } : {}),
  };
  try {
    result.answer = turnAnswer(o.store, run.said);
  } catch (error) {
    console.error('[chat] reading the answer of a host turn failed:', error);
  }
  let dropped = shouldDrop(run, { ...result, dropped: false });
  if (dropped)
    try {
      o.store.deleteTurn(turnId);
      o.store.deleteItems(run.posted);
      putBackHostNotes(o.store, run.notes);
      o.giveBack();
    } catch (error) {
      console.error('[chat] dropping a host turn failed:', error);
      dropped = false;
    }
  run.result = { ...result, dropped };
  if (!dropped) reportSaid(run, o);
  return dropped;
}

/** A kept turn's agent messages are reported now (memory search indexes them; a topic turns unread). */
function reportSaid(run: HostRun, o: { store: ConversationStore; report(item: AgentItem): void }) {
  for (const id of run.said)
    try {
      const item = o.store.item(id);
      if (item?.kind === 'agent') o.report(item);
    } catch (error) {
      console.error('[chat] reporting a message of a host turn failed:', error);
    }
}

// Host notes ---------------------------------------------------------------------------------------------------

const NOTES_KEY = 'host_notes';
/** The most host notes kept for the next turn (the newest). */
export const MAX_HOST_NOTES = 20;

/** A line for the next turn; `key` (a schedule id…): a newer note with the same key replaces it. */
export interface HostNote {
  text: string;
  key?: string;
}

function readNotes(store: ConversationStore): HostNote[] {
  try {
    const notes = store.getJson<unknown>(NOTES_KEY);
    if (!Array.isArray(notes)) return [];
    return notes.flatMap((note): HostNote[] => {
      if (typeof note === 'string') return [{ text: note }];
      const { text, key } = (note ?? {}) as { text?: unknown; key?: unknown };
      if (typeof text !== 'string') return [];
      return [{ text, ...(typeof key === 'string' ? { key } : {}) }];
    });
  } catch (error) {
    console.error('[chat] reading the host notes failed:', error);
    return [];
  }
}

function writeNotes(store: ConversationStore, notes: readonly HostNote[]) {
  try {
    store.setJson(NOTES_KEY, notes.length ? notes.slice(-MAX_HOST_NOTES) : undefined);
  } catch (error) {
    console.error('[chat] storing the host notes failed:', error);
  }
}

/** Keeps the note for the next turn: it replaces an older one with the same key; the oldest go past MAX_HOST_NOTES. */
export function addHostNote(store: ConversationStore, text: string, key?: string): void {
  const clean = text.trim();
  if (!clean) return;
  const kept = readNotes(store).filter(note => key === undefined || note.key !== key);
  writeNotes(store, [...kept, { text: clean, ...(key !== undefined ? { key } : {}) }]);
}

/** The notes waiting for the next turn, taken (they are gone from the meta). */
export function takeHostNotes(store: ConversationStore): HostNote[] {
  const notes = readNotes(store);
  if (notes.length) writeNotes(store, []);
  return notes;
}

/** Notes a dropped turn consumed wait again, before any added since (a newer note with the same key wins). */
export function putBackHostNotes(store: ConversationStore, notes: readonly HostNote[]): void {
  if (!notes.length) return;
  const since = readNotes(store);
  const keys = new Set(since.flatMap(note => (note.key === undefined ? [] : [note.key])));
  writeNotes(store, [...notes.filter(note => note.key === undefined || !keys.has(note.key)), ...since]);
}

/**
 * A turn starts with these inputs (storeInputs): the host notes waiting now ride on its first input (taken only now,
 * so a restart while it waited loses none; put back if storing fails).
 */
export function storeStartInputs(
  store: ConversationStore,
  turnId: string,
  given: readonly Input[],
): { inputs: readonly Input[]; notes: HostNote[] } {
  const notes = takeHostNotes(store);
  const [first, ...rest] = given;
  const inputs = notes.length && first ? [{ ...first, message: withHostNotes(first.message, notes) }, ...rest] : given;
  try {
    storeInputs(store, turnId, inputs, true);
  } catch (error) {
    putBackHostNotes(store, notes);
    throw error;
  }
  return { inputs, notes };
}

/** The notes as <context> lines, before the local time (the input's last part, turn-input.ts). */
export function withHostNotes(message: UserModelMessage, notes: readonly HostNote[]): UserModelMessage {
  if (!notes.length || typeof message.content === 'string') return message;
  const parts = [...message.content];
  const time = parts.pop();
  const lines = notes.map(note => ({ type: 'text' as const, text: `<context>${note.text}</context>` }));
  return { ...message, content: [...parts, ...lines, ...(time ? [time] : [])] };
}
