// The morning review as the host wires it (review.ts): once a day, at the start of the first allowed window, main reads
// the topics' news. What it keeps across restarts lives in main's meta. Its turn's input carries topic summaries (text
// from web pages, maybe): its memory notes are untrusted, like a turn that used the browser.
import { type HeartbeatView, MAIN, type ServerMessageOf } from '@mose/protocol';
import { type Conversation, InputError } from '../chat/conversation.ts';
import type { TranscriptStore } from '../chat/transcript.ts';
import type { Memory } from '../memory/memory.ts';
import { openNowRows } from '../memory/now.ts';
import { userZone } from '../shared/time.ts';
import type { FeedLog } from './feed.ts';
import { heartbeatView, loadHeartbeat } from './heartbeat.ts';
import { loadProactivePreferences } from './preferences.ts';
import { Review, type ReviewAttempts, type ReviewDeps, ReviewRefusal } from './review.ts';
import type { ReviewTarget } from './types.ts';

const LAST_REVIEW_DAY = 'review_last_day';
const LAST_REVIEW_AT = 'review_last_at';
const REVIEW_ATTEMPTS = 'review_attempts';
/** '1' while the user has the heartbeat (this review) paused. */
const REVIEW_PAUSED = 'review_paused';

export interface MorningParts extends Pick<ReviewDeps, 'hasModel' | 'ready' | 'notify' | 'changed' | 'log'> {
  store: TranscriptStore;
  main(): Conversation;
  memory: Memory;
  feed: FeedLog;
}

export function morningReview({ store, main, memory, feed, log, ...rest }: MorningParts): Review {
  const target: ReviewTarget = {
    startHost: request => {
      const start = main().startHost(request);
      if ('turnId' in start) memory.untrustTurn(start.turnId);
      return start;
    },
    get busy() {
      return main().busy;
    },
    get userActive() {
      return main().userActive();
    },
  };
  return new Review({
    ...rest,
    main: () => target,
    feed,
    preferences: () => loadProactivePreferences(memory.store, log),
    heartbeat: () => loadHeartbeat(memory.store, log),
    openNow: () => openNowRows(memory.store.read('NOW.md')),
    zone: userZone,
    title: id => store.conversation(id)?.title || 'Main chat',
    lastDay: () => store.getMeta(MAIN, LAST_REVIEW_DAY),
    setLastDay: day => store.setMeta(MAIN, LAST_REVIEW_DAY, day),
    lastAt: () => store.getMeta(MAIN, LAST_REVIEW_AT) ?? feed.view().find(entry => entry.kind === 'review')?.at,
    setLastAt: at => store.setMeta(MAIN, LAST_REVIEW_AT, at),
    attempts: () => {
      const saved = store.getMeta(MAIN, REVIEW_ATTEMPTS);
      return saved ? (JSON.parse(saved) as ReviewAttempts) : undefined;
    },
    setAttempts: a => store.setMeta(MAIN, REVIEW_ATTEMPTS, JSON.stringify(a)),
    paused: () => store.getMeta(MAIN, REVIEW_PAUSED) === '1',
    setPaused: paused => store.setMeta(MAIN, REVIEW_PAUSED, paused ? '1' : '0'),
    log,
  });
}

/** The heartbeat's row for the pages (heartbeat.ts): the review's state with its last Activity row; its actions. */
export class HeartbeatRow {
  readonly #review: () => Review | undefined;
  readonly #parts: Pick<MorningParts, 'feed' | 'memory' | 'log'>;
  /** The row as pages last got it (send()). */
  #sent: string | undefined;

  constructor(review: () => Review | undefined, parts: Pick<MorningParts, 'feed' | 'memory' | 'log'>) {
    this.#review = review;
    this.#parts = parts;
  }

  /** Undefined until the review exists. */
  view(): HeartbeatView | undefined {
    const review = this.#review();
    if (!review) return undefined;
    const { feed, memory, log } = this.#parts;
    return heartbeatView({
      state: review.state(),
      paused: review.paused,
      lastResult: feed.view().find(entry => entry.kind === 'review')?.summary,
      prefs: loadProactivePreferences(memory.store, log),
      zone: userZone(),
      now: Date.now(),
    });
  }

  /** Sends the row (`heartbeat`) when it differs from the one last sent: after Activity changed (the review's state
   * or its row). */
  send(broadcast: (message: ServerMessageOf<'heartbeat'>) => void): void {
    const row = this.view();
    const json = JSON.stringify(row);
    if (!row || json === this.#sent) return;
    this.#sent = json;
    broadcast({ t: 'heartbeat', heartbeat: row });
  }

  /** heartbeat.action: Run now, Pause, Resume; a refusal reaches the page as an `input` error with its text. */
  act(action: 'pause' | 'resume' | 'runNow'): void {
    const review = this.#review();
    if (!review) throw new InputError('The heartbeat is not available.');
    try {
      if (action === 'runNow') review.runNow();
      else review.setPaused(action === 'pause');
    } catch (error) {
      if (error instanceof ReviewRefusal) throw new InputError(error.message);
      throw error;
    }
  }
}
