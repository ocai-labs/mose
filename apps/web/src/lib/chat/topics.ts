// The conversation list's topics: their order, which show, and the hover's "how long ago". Pure.
import { MAX_TITLE, type Topic } from '@mose/protocol';
import { t } from '@/lib/i18n.ts';

const newestFirst = (one: Topic, other: Topic) => other.updatedAt.localeCompare(one.updatedAt);

/**
 * The list's two groups: Side chats (pinned first, then the latest activity first) and the archived ones (latest
 * activity first, their pins ignored), shown only on request.
 */
export function sortTopics(topics: readonly Topic[]): { live: Topic[]; archived: Topic[] } {
  const live = topics
    .filter(topic => !topic.archived)
    .sort((one, other) => Number(other.pinned) - Number(one.pinned) || newestFirst(one, other));
  const archived = topics.filter(topic => topic.archived).sort(newestFirst);
  return { live, archived };
}

/** What a button that opens the list says about the side chats: one waits for the user, or one has news. */
export type ListHint = 'waiting' | 'unread' | undefined;

/** A topic where the browser waits for the user (archived or not) first, then an unread one that is not archived. */
export function listHint(topics: readonly Topic[]): ListHint {
  if (topics.some(topic => topic.waiting)) return 'waiting';
  if (topics.some(topic => topic.unread && !topic.archived)) return 'unread';
  return undefined;
}

/** How long ago, as the list shows it on hover: Just now, 5m, 3h, 2d. */
export function ago(iso: string, now = Date.now()): string {
  const minutes = Math.floor((now - Date.parse(iso)) / 60_000);
  if (!Number.isFinite(minutes) || minutes < 1) return t('Just now');
  if (minutes < 60) return t('{count}m', { count: minutes });
  if (minutes < 24 * 60) return t('{count}h', { count: Math.floor(minutes / 60) });
  return t('{count}d', { count: Math.floor(minutes / (24 * 60)) });
}

/** A title as typed into Rename: one line, trimmed, at most MAX_TITLE; empty when there is nothing to keep. */
export const cleanTitle = (title: string) => title.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE);
