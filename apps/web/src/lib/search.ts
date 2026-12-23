// The search palette: pure helpers for grouping the host's hits and the recent conversations shown before typing.
import { type ChatItem, MAIN, type SearchHit, type SearchHitKind, type Topic } from '@mose/protocol';
import { withoutBreaks } from '@mose/protocol/reply-breaks';
import { t } from './i18n.ts';

export const searchKindLabels = (): Record<SearchHitKind, string> => ({
  conversation: t('Chats'),
  doc: t('Documents'),
  memory: t('Memory'),
});
const kindOrder: readonly SearchHitKind[] = ['conversation', 'doc', 'memory'];

export interface SearchGroup {
  kind: SearchHitKind;
  label: string;
  hits: SearchHit[];
}

/** Non-empty groups in Chats / Documents / Memory order, hits in the host's order within each. */
export function searchGroups(hits: readonly SearchHit[]): SearchGroup[] {
  const labels = searchKindLabels();
  return kindOrder
    .map(kind => ({ kind, label: labels[kind], hits: hits.filter(hit => hit.kind === kind) }))
    .filter(group => group.hits.length > 0);
}

/** A hit's title as the page shows it: the main chat in the page's language, a topic by the title it has now. */
export function hitTitle(hit: SearchHit, topics: readonly Topic[]): string {
  if (hit.kind !== 'conversation') return hit.title;
  if (hit.target === MAIN) return t('Main chat');
  return topics.find(topic => topic.id === hit.target)?.title || hit.title;
}

export interface RecentConversation {
  id: string;
  title: string;
  summary: string;
  at?: string;
}
const oneLine = (text: string) => text.replace(/\s+/gu, ' ').trim().slice(0, 160);

/** For the empty search: main first (its last message), then topics newest first; archived ones left out. */
export function recentConversations(
  mainItems: readonly ChatItem[],
  topics: readonly Topic[],
  limit = 8,
): RecentConversation[] {
  const last = mainItems.findLast(item => (item.kind === 'agent' || item.kind === 'user') && item.text.trim());
  const at = mainItems.findLast(item => item.kind === 'user' && item.at);
  const main: RecentConversation = {
    id: MAIN,
    title: t('Main chat'),
    summary: last && 'text' in last ? oneLine(withoutBreaks(last.text)) : '',
    ...(at?.kind === 'user' && at.at ? { at: at.at } : {}),
  };
  const live = topics
    .filter(topic => !topic.archived)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .map(topic => ({ id: topic.id, title: topic.title, summary: '', at: topic.updatedAt }));
  return [main, ...live].slice(0, limit);
}
