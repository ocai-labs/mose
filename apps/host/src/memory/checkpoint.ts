// Checkpoints: now and then each conversation's new part is summarised into the journal by
// one hidden structured call. Every rule is the host's, checked without a model:
// - each extracted item cites the words it rests on and the message they are in; the host looks the quote up
//   (quote.ts: NFKC, no whitespace). A quote found in another message corrects `src` only when the cited id is unknown;
//   an unverified durable item becomes an untrusted, low-confidence inbox candidate, never a verified journal line;
//   one that only the assistant said is untrusted and low too, unless it is the assistant's own commitment;
// - from the first browser turn of a window until the next window starts, everything is untrusted and NOW is not
//   changed (the cursor keeps `browserSince`);
// - items that carry a secret are dropped; standing rules never become NOW rows, and NOW changes pass the same check
//   as any rewrite of NOW.md (validate.ts); an assistant's acknowledgement of a standing rule is not a durable item
//   (the user's own words carry it);
// - a candidate already noted in the inbox from the same window is not noted twice;
// - the segment stops before a turn that is running or has not started, and at the prompt's size cap (the rest is the
//   next flush's); a segment without text still moves the cursor;
// - a failed call or write leaves the cursor where it was (retried after RETRY_MS); one flush at a time per
//   conversation; a conversation deleted meanwhile gets nothing written.
// The cursor lives in the conversation's meta under `checkpoint`. One flush writes the inbox, the journal and NOW (in
// that order, as one serialized memory edit) and queues one memory commit.
import { z } from 'zod';
import type { ConversationStore, TranscriptStore } from '../chat/transcript.ts';
import type { ObjectCaller } from '../model/object.ts';
import { localDate } from '../shared/time.ts';
import {
  CHECKPOINT_SYSTEM,
  checkpointPrompt,
  readSegment,
  type Segment,
  type SegmentMessage,
} from './checkpoint-segment.ts';
import { appendJournal, journalEntry } from './journal.ts';
import type { Memory } from './memory.ts';
import { applyNowChanges, type NowChange, openNowRows } from './now.ts';
import { cleanQuote, MIN_QUOTE, quoteKey } from './quote.ts';
import { containsSecrets } from './secrets.ts';
import { serialized } from './serial.ts';
import { validateRewrite } from './validate.ts';

export const EXTRACT_TYPES = ['fact', 'event', 'preference', 'commitment', 'correction', 'procedural'] as const;
export const CONFIDENCES = ['low', 'medium', 'high'] as const;
export type ExtractType = (typeof EXTRACT_TYPES)[number];
export type Confidence = (typeof CONFIDENCES)[number];

/** When a checkpoint is due. */
export const checkpointPolicy = { turns: 6, tokens: 40_000, idleMs: 5 * 60_000 };
/** After a failed flush, the next try waits this long (a failing model is not called on every timer tick). */
export const RETRY_MS = 5 * 60_000;
/** The meta key of the cursor. */
export const CHECKPOINT_KEY = 'checkpoint';

/** A quote longer than this is not checked (the prompt asks for at most 80 characters). */
const MAX_QUOTE = 300;
const SUMMARY_CHARS = 2000;

export const CHECKPOINT_SCHEMA = z.object({
  summaryMarkdown: z.string(),
  items: z.array(
    z.object({
      type: z.enum(EXTRACT_TYPES),
      confidence: z.enum(CONFIDENCES),
      claim: z.string(),
      quote: z.string(),
      src: z.string(),
      durable: z.boolean(),
      trusted: z.boolean(),
    }),
  ),
  nowChanges: z.array(z.object({ op: z.enum(['add', 'done', 'remove']), text: z.string() })),
});
export type CheckpointAnswer = z.infer<typeof CHECKPOINT_SCHEMA>;

/** One extraction as the model reported it. */
export type ExtractedItem = CheckpointAnswer['items'][number];
/** After the host's check: `verified` means the quote is in message `src` (corrected when the cited id was unknown). */
export interface VerifiedItem extends ExtractedItem {
  verified: boolean;
}

/**
 * Checks each item's quote against the segment. Rule: after cleanQuote, a quote counts only if it is at least
 * MIN_QUOTE long (quoteKey), at most MAX_QUOTE, and appears in the cited message; when `src` is not a segment id, the
 * first message containing it becomes `src` (the user's messages first). A known id that does not contain it is not
 * searched elsewhere. Items whose claim or quote holds a secret are dropped. A quote that no user message of the
 * segment holds rests on the assistant's words: unless the item is the assistant's own commitment it is untrusted and
 * low. An assistant's commitment that reads as a standing rule is an acknowledgement: it stays in the journal but is
 * not durable.
 */
export function verifyItems(
  items: readonly ExtractedItem[],
  messages: readonly SegmentMessage[],
  isStandingRule: (text: string) => boolean = () => false,
): VerifiedItem[] {
  const keyed = new Map(messages.map(message => [message.id, quoteKey(message.text)]));
  const ordered = [...messages.filter(m => m.role === 'user'), ...messages.filter(m => m.role !== 'user')];
  /** The id of the message the quote is in, if it counts. */
  const locate = (key: string, quote: string, src: string): string | undefined => {
    if (key.length < MIN_QUOTE || quote.length > MAX_QUOTE) return undefined;
    const cited = keyed.get(src);
    if (cited !== undefined) return cited.includes(key) ? src : undefined;
    return ordered.find(message => keyed.get(message.id)!.includes(key))?.id;
  };
  return items.flatMap(item => {
    const claim = item.claim.replace(/\s+/gu, ' ').trim();
    const quote = cleanQuote(item.quote);
    if (!claim || containsSecrets(claim) || containsSecrets(quote)) return [];
    const src = item.src.trim();
    const key = quoteKey(quote);
    const found = locate(key, quote, src);
    const byAssistant = found !== undefined && messages.find(message => message.id === found)?.role === 'assistant';
    const assistantOnly =
      byAssistant && !messages.some(message => message.role === 'user' && keyed.get(message.id)!.includes(key));
    const acknowledgement = item.type === 'commitment' && byAssistant && isStandingRule(`${claim} ${quote}`);
    return [
      {
        ...item,
        claim,
        quote,
        src: found ?? src,
        verified: found !== undefined,
        ...(assistantOnly && item.type !== 'commitment' && { trusted: false, confidence: 'low' as const }),
        ...(acknowledgement && { durable: false }),
      },
    ];
  });
}

/** A journal line for a verified item: `- [type|confidence] claim · quote: "…" · src: <item id>`. */
export const verifiedLine = (item: VerifiedItem): string =>
  `- [${item.type}|${item.confidence}] ${item.claim} · quote: "${item.quote}" · src: ${item.src}`;

/** An inbox candidate's text: `[type|confidence] claim`, so consolidation can route it by kind. */
export const candidateText = (type: ExtractType, confidence: Confidence, claim: string): string =>
  `[${type}|${confidence}] ${claim}`;

const TAG = /^\[(?:fact|event|preference|commitment|correction|procedural)\|(?:low|medium|high)\]\s*/u;
/** Dedupe key: the claim without its tag, punctuation, whitespace, case or a leading "user"/"用户". */
export const noteKey = (text: string): string =>
  text
    .replace(TAG, '')
    .normalize('NFKC')
    .toLocaleLowerCase()
    .replace(/[\s\p{P}]/gu, '')
    .replace(/^user/u, '')
    .replace(/^用户/u, '');

export interface CheckpointState {
  now: number;
  /** When the last turn ended. */
  idleSince?: number | undefined;
  /** Turns ended since the cursor. */
  turns: number;
  /** Context tokens added since the cursor. */
  tokens: number;
}

/** After a turn, flush once enough piled up; on the timer also once the conversation has been idle a while. */
export function checkpointDue(state: CheckpointState, point: 'turnEnd' | 'timer', policy = checkpointPolicy): boolean {
  if (state.turns < 1) return false;
  if (state.turns >= policy.turns || state.tokens >= policy.tokens) return true;
  return point === 'timer' && state.idleSince !== undefined && state.now - state.idleSince >= policy.idleMs;
}

/** The per-conversation cursor, as stored in meta. */
export interface CheckpointCursor {
  /** Items up to this seq are summarised. */
  itemSeq: number;
  /** When the last checkpoint was written (ISO), '' before the first. */
  at: string;
  /** Turns ended, and context tokens added, since the cursor. */
  turns: number;
  tokens: number;
  /** Where the current window began (its first model message seq), and when (ISO): same-window dedupe looks at notes
   * since then. */
  windowStart: number;
  windowAt?: string;
  /** The context use the last turn reported, to count growth. */
  used?: number;
  lastTurnAt?: number;
  lastTurnId?: string;
  /** The last summary (cut), so the next one does not repeat it. */
  summary?: string;
  /** The item seq of the first browser turn checkpointed in the current window: from there until the window ends,
   * everything is untrusted and NOW is not changed. */
  browserSince?: number;
  /** The last model message seq the checkpoints have covered. */
  throughSeq?: number;
  /** The last model message seq when each recent turn ended (to tell how far a partial segment reached). */
  turnEnds?: [string, number][];
}

/** A successful flush: the summary, when it was written, and the last model message seq it covers. */
export interface FlushResult {
  summary: string;
  at: string;
  throughSeq: number;
}

/** Turn ends kept in the cursor. */
const TURN_ENDS = 30;

export interface CheckpointDeps {
  transcript: TranscriptStore;
  memory: Memory;
  objects: ObjectCaller;
  now?: () => number;
  log(line: string): void;
  /** Standing rules are refused as NOW rows. The default refuses nothing (memory/standing-rule.ts supplies it). */
  isStandingRule?(text: string): boolean;
}

export class Checkpoints {
  readonly #d: CheckpointDeps;
  readonly #now: () => number;
  readonly #isStandingRule: (text: string) => boolean;
  readonly #running = new Map<string, Promise<FlushResult | undefined>>();
  readonly #failedAt = new Map<string, number>();
  readonly #listeners = new Set<(conversation: string, result: FlushResult) => void>();

  constructor(d: CheckpointDeps) {
    this.#d = d;
    this.#now = d.now ?? Date.now;
    this.#isStandingRule = d.isStandingRule ? text => d.isStandingRule!(text) : () => false;
  }

  /** Summarise everything after this conversation's checkpoint cursor; never throws; one flush at a time per
   * conversation (a second call reuses the running one). Returns the summary and the last model message seq it
   * covers, or undefined (nothing new, no model, failure). */
  flush(conversation: string, o: { signal: AbortSignal }): Promise<FlushResult | undefined> {
    const running = this.#running.get(conversation);
    if (running) return running;
    const task = this.#flush(conversation, o.signal)
      .catch(error => {
        this.#failed(conversation, error instanceof Error ? error.message : String(error));
        return undefined;
      })
      .finally(() => this.#running.delete(conversation));
    this.#running.set(conversation, task);
    return task;
  }

  /** Calls `listener` after every successful flush, whoever started it. Returns the unsubscribe. */
  onFlushed(listener: (conversation: string, result: FlushResult) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Whether a checkpoint is due now (6 turns / 40k tokens since the cursor / 5 min idle after a turn). */
  due(conversation: string, now: number, point: 'turnEnd' | 'timer'): boolean {
    if (this.#running.has(conversation)) return false;
    const failed = this.#failedAt.get(conversation);
    if (failed !== undefined && now - failed < RETRY_MS) return false;
    const cursor = this.#cursor(this.#d.transcript.forConversation(conversation));
    return checkpointDue({ now, idleSince: cursor.lastTurnAt, turns: cursor.turns, tokens: cursor.tokens }, point);
  }

  /** A new window started (`startSeq`: the window's first model message): same-window dedupe looks only at notes
   * from now on, context growth is counted afresh, and the browser's distrust ends. The item cursor stays: what the
   * switch's flush did not journal is still the next checkpoint's. */
  windowStarted(conversation: string, startSeq: number): void {
    const store = this.#d.transcript.forConversation(conversation);
    const { used: _used, browserSince: _browserSince, ...cursor } = this.#cursor(store);
    this.#save(store, { ...cursor, windowStart: startSeq, windowAt: new Date(this.#now()).toISOString() });
  }

  /** A turn ended. `tokens`: the window's context use at its end (input tokens of its last step), to count growth. */
  turnEnded(conversation: string, info: { turnId: string; tokens?: number; now: number }): void {
    const store = this.#d.transcript.forConversation(conversation);
    const cursor = this.#cursor(store);
    if (cursor.lastTurnId === info.turnId) return;
    const next: CheckpointCursor = {
      ...cursor,
      turns: cursor.turns + 1,
      lastTurnAt: info.now,
      lastTurnId: info.turnId,
      turnEnds: [...(cursor.turnEnds ?? []), [info.turnId, store.lastMessageSeq()] as [string, number]].slice(
        -TURN_ENDS,
      ),
    };
    if (info.tokens !== undefined) {
      if (cursor.used !== undefined) next.tokens += Math.max(0, info.tokens - cursor.used);
      next.used = info.tokens;
    }
    this.#save(store, next);
  }

  async #flush(conversation: string, signal: AbortSignal): Promise<FlushResult | undefined> {
    const record = this.#d.transcript.conversation(conversation);
    if (!record || signal.aborted) return undefined;
    const store = this.#d.transcript.forConversation(conversation);
    const start = this.#cursor(store);
    const segment = readSegment(store, start);
    if (!segment.messages.length) {
      // Nothing to summarise (failed or tool-only turns, or a turn not finished): the counters start again, so the
      // timer does not look at it every minute; the items read move behind the cursor.
      this.#advance(store, start, segment, {});
      return undefined;
    }
    const now = this.#d.memory.store.read('NOW.md');
    const result = await this.#d.objects.object({
      role: 'background',
      system: CHECKPOINT_SYSTEM,
      prompt: checkpointPrompt(segment, { previous: start.summary, openNow: openNowRows(now), now: this.#now() }),
      schema: CHECKPOINT_SCHEMA,
      signal,
    });
    if ('failed' in result) return this.#failed(conversation, result.reason);
    if (signal.aborted) return undefined;
    const summary = result.value.summaryMarkdown.trim();
    if (!summary) return this.#failed(conversation, 'empty summary');

    const items = verifyItems(result.value.items, segment.messages, this.#isStandingRule);
    const verified = items.filter(item => item.verified).map(verifiedLine);
    // One memory edit at a time (serial.ts): no consolidation, remember or forget writes between these.
    const written = await serialized(this.#d.memory, async () => {
      // Deleted while the call ran: nothing is written, and its meta is not made again.
      const current = this.#d.transcript.conversation(conversation);
      if (signal.aborted || !current) return undefined;
      const at = this.#now();
      const title = current.kind === 'main' ? 'Main chat' : current.title || 'Topic';
      // The inbox first: when it cannot be written, nothing else is, and the cursor stays before these candidates.
      try {
        this.#note(conversation, items, segment, start, at);
      } catch (error) {
        return this.#failed(conversation, `inbox write failed: ${(error as Error).message}`);
      }
      try {
        appendJournal(
          this.#d.memory,
          localDate(at),
          journalEntry({ from: segment.from, at, title, summary, verified }),
        );
      } catch (error) {
        return this.#failed(conversation, `journal write failed: ${(error as Error).message}`);
      }
      if (!segment.browser) this.#guarded('NOW', () => this.#applyNow(result.value.nowChanges, at));
      this.#d.memory.git.commit(`Checkpoint: ${title}`);
      return at;
    });
    if (written === undefined) return undefined;
    this.#failedAt.delete(conversation);
    const at = new Date(written).toISOString();
    if (!this.#advance(store, start, segment, { at, summary: summary.slice(-SUMMARY_CHARS) })) return undefined;
    const flushed: FlushResult = { summary, at, throughSeq: segment.throughSeq };
    for (const listener of this.#listeners)
      try {
        listener(conversation, flushed);
      } catch (error) {
        this.#d.log(`[memory] a checkpoint listener failed: ${(error as Error).message.slice(0, 200)}`);
      }
    return flushed;
  }

  /** Moves the cursor past `segment`. Turns that ended meanwhile still count, and a capped segment keeps its counters
   * (the rest is due at once); a window that started meanwhile keeps its later start and its own browser state.
   * Whether the conversation still exists (a deleted one gets no meta). */
  #advance(
    store: ConversationStore,
    start: CheckpointCursor,
    segment: Segment,
    written: { at?: string; summary?: string },
  ): boolean {
    if (!this.#d.transcript.conversation(store.id)) return false;
    const current = this.#cursor(store);
    const sameWindow = current.windowStart === start.windowStart && current.windowAt === start.windowAt;
    const next: CheckpointCursor = {
      ...current,
      ...written,
      itemSeq: Math.max(current.itemSeq, segment.end),
      throughSeq: Math.max(current.throughSeq ?? 0, segment.throughSeq),
    };
    if (!segment.capped) {
      next.turns = Math.max(0, current.turns - start.turns);
      next.tokens = Math.max(0, current.tokens - start.tokens);
    }
    if (segment.browserAt !== undefined && sameWindow && current.browserSince === undefined)
      next.browserSince = segment.browserAt;
    this.#save(store, next);
    return true;
  }

  /** Durable items become inbox candidates, unless the same window already noted them. */
  #note(conversation: string, items: VerifiedItem[], segment: Segment, cursor: CheckpointCursor, at: number): boolean {
    const since = cursor.windowAt ? Date.parse(cursor.windowAt) : 0;
    const seen = this.#d.memory.store
      .readInbox()
      .filter(entry => entry.conversationId === conversation && Date.parse(entry.at) >= since)
      .map(entry => ({ key: noteKey(entry.text), trusted: entry.trust === 'trusted' }));
    const turnOfMessage = new Map(segment.messages.map(message => [message.id, message.turnId]));
    // A verified item is sourced at the message it quotes; an unverified one at the checkpoint. The time is in base
    // 36: thirteen decimal digits can pass the card-number check, and the store would redact the whole line.
    const source = (item: VerifiedItem) =>
      item.verified
        ? { turnId: turnOfMessage.get(item.src) || 'checkpoint', itemId: item.src }
        : { turnId: 'checkpoint', itemId: `checkpoint-${at.toString(36)}` };
    let noted = false;
    for (const item of items) {
      if (!item.durable) continue;
      const trusted = !segment.browser && item.trusted && item.verified;
      const key = noteKey(item.claim);
      if (alreadyNoted(seen, key, trusted)) continue;
      this.#d.memory.store.appendInbox({
        at: new Date(at).toISOString(),
        trust: trusted ? 'trusted' : 'untrusted',
        conversationId: conversation,
        ...source(item),
        text: candidateText(item.type, item.verified ? item.confidence : 'low', item.claim),
      });
      seen.push({ key, trusted });
      noted = true;
    }
    if (noted) this.#d.memory.search.updateFile('inbox.md');
    return noted;
  }

  /** NOW changes, checked like any rewrite of NOW.md (budget, pins, deletion ratio, open items: the rows removed on
   * purpose aside); a change set that fails is not written. */
  #applyNow(changes: readonly NowChange[], at: number): void {
    if (!changes.length) return;
    const before = this.#d.memory.store.read('NOW.md');
    const next = applyNowChanges(before, changes, { today: localDate(at), isStandingRule: this.#isStandingRule });
    if (!next.changed) return;
    const check = validateRewrite('NOW.md', before, next.content, { resolvedNow: next.removed });
    if (!check.ok) {
      this.#d.log(`[memory] checkpoint NOW changes refused: ${check.problems.join('; ').slice(0, 300)}`);
      return;
    }
    this.#d.memory.store.writeWhole('NOW.md', next.content);
    this.#d.memory.search.updateFile('NOW.md');
  }

  #guarded(what: string, run: () => unknown): void {
    try {
      run();
    } catch (error) {
      this.#d.log(`[memory] checkpoint ${what} write failed: ${(error as Error).message.slice(0, 200)}`);
    }
  }

  #failed(conversation: string, reason: string): undefined {
    this.#failedAt.set(conversation, this.#now());
    if (reason !== 'aborted') this.#d.log(`[memory] checkpoint of ${conversation} failed: ${reason.slice(0, 200)}`);
    return undefined;
  }

  #cursor(store: ConversationStore): CheckpointCursor {
    let raw: Partial<CheckpointCursor> | undefined;
    try {
      raw = store.getJson<Partial<CheckpointCursor>>(CHECKPOINT_KEY);
    } catch {
      raw = undefined;
    }
    const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
    const str = (value: unknown) => (typeof value === 'string' ? value : undefined);
    const cursor: CheckpointCursor = {
      itemSeq: num(raw?.itemSeq) ?? 0,
      at: str(raw?.at) ?? '',
      turns: num(raw?.turns) ?? 0,
      tokens: num(raw?.tokens) ?? 0,
      windowStart: num(raw?.windowStart) ?? 0,
    };
    // An unreadable field is dropped, never fatal: at worst the next flush covers more than it needs to.
    for (const key of ['windowAt', 'lastTurnId', 'summary'] as const) {
      const value = str(raw?.[key]);
      if (value !== undefined) cursor[key] = value;
    }
    for (const key of ['used', 'lastTurnAt', 'browserSince', 'throughSeq'] as const) {
      const value = num(raw?.[key]);
      if (value !== undefined) cursor[key] = value;
    }
    const ends = Array.isArray(raw?.turnEnds) ? raw.turnEnds : [];
    const turnEnds = ends.filter(
      (end): end is [string, number] => Array.isArray(end) && typeof end[0] === 'string' && num(end[1]) !== undefined,
    );
    if (turnEnds.length) cursor.turnEnds = turnEnds;
    return cursor;
  }

  #save(store: ConversationStore, cursor: CheckpointCursor): void {
    store.setJson(CHECKPOINT_KEY, cursor);
  }
}

/** A claim contained in, or containing, a note of the same window is a duplicate. Only a trusted note absorbs a
 * trusted item, so a browser-tainted note never lowers what is kept. */
function alreadyNoted(seen: readonly { key: string; trusted: boolean }[], key: string, trusted: boolean): boolean {
  if (key.length < 4) return false;
  return seen.some(
    note => note.key.length >= 4 && (note.trusted || !trusted) && (note.key.includes(key) || key.includes(note.key)),
  );
}
