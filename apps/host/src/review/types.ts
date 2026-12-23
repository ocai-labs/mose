// The shared shapes of the feed and the main chat's review: a feed entry is one Activity line
// as kept, with its detail and its whole note (packages/protocol feed.ts; pages get the line and ask for the detail);
// where entries are kept (FeedRepo, implemented by TranscriptStore); the feed as the review reads and marks it (Feed);
// and the main chat as the review starts its turn there (ReviewTarget).
import type { ActivityDetail, ActivityEntry, ActivityNote } from '@mose/protocol';
import type { HostTurnRequest, HostTurnStart } from '../chat/host-turn.ts';

/** A feed row as kept: its Activity line, its detail (request, steps, reply) and its note whole (with its lines). */
export type FeedEntry = Omit<ActivityEntry, 'note'> &
  Omit<ActivityDetail, 'lines'> & {
    note?: ActivityNote;
  };

/** The feed table. feed: newest first. pendingFeed: review = 'pending', oldest first. pendingIn: the ids still pending
 * for one conversation. markFeed changes `review` only (on any entry, pending or not). */
export interface FeedRepo {
  addFeed(e: FeedEntry): void;
  feed(limit: number): FeedEntry[];
  /** The entry with this id; undefined for one not kept (never written, or pruned). */
  feedEntry(id: string): FeedEntry | undefined;
  pendingFeed(): FeedEntry[];
  markFeed(ids: readonly string[], mark: 'reviewed' | 'seen'): void;
  /** Sets an entry's note and nothing else; an unknown id is skipped. */
  noteFeed(id: string, note: ActivityNote): void;
  pendingIn(conversation: string): string[];
  /** Keeps the newest `keep` entries; pending ones older than that go too (the review has been off for long). */
  pruneFeed(keep: number): void;
}

/** The feed as the host uses it: add gives the entry a fresh id unless it names one (then it replaces that row);
 * view is Activity (newest first) without the detail, its summaries clipped for pages; pending is not clipped. */
export interface Feed {
  pending(): FeedEntry[];
  markReviewed(ids: readonly string[]): void;
  add(e: Omit<FeedEntry, 'id'> & { id?: string }): FeedEntry;
  view(limit?: number): ActivityEntry[];
}

/** The main chat, as the review sees it: startHost (Conversation.startHost), a turn runs or waits there (busy), and
 * the user is talking there (userActive, Conversation.userActive). */
export interface ReviewTarget {
  startHost(r: HostTurnRequest): HostTurnStart;
  readonly busy: boolean;
  readonly userActive: boolean;
}
