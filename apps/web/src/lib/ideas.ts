// The Ideas page's wording and grouping. Pure; the page is components/ideas-page/, every rule is the host's
// (apps/host/src/ideas/).
import {
  CATALOGUE_CATEGORIES,
  type CatalogueCategory,
  type CatalogueIdea,
  type IdeaCard,
  type IdeasState,
} from '@mose/protocol';
import { whenLabel } from '@/lib/chat/schedule.ts';
import { t } from './i18n.ts';

export const catalogueLabel = (category: CatalogueCategory): string =>
  ({
    productivity: t('Productivity'),
    health: t('Health & fitness'),
    finance: t('Financial management'),
    relationships: t('Relationships'),
    shopping: t('Shopping'),
  })[category];

/** The catalogue in its groups' order; a group whose entries were all dismissed is left out. */
export function groupCatalogue(entries: readonly CatalogueIdea[]) {
  return CATALOGUE_CATEGORIES.map(category => ({
    category,
    entries: entries.filter(entry => entry.category === category),
  })).filter(group => group.entries.length > 0);
}

/** Refresh is possible: ideas on, none being made, and some refreshes left today. */
export const canRefresh = (state: IdeasState) => state.enabled && !state.generating && state.manualLeft > 0;

export function refreshLabel(state: IdeasState): string {
  if (state.generating) return t('Thinking…');
  if (!state.enabled || state.manualLeft > 0) return t('Refresh · {count} left today', { count: state.manualLeft });
  return t('No refreshes left today');
}

/** Where an idea came from, in the page's language. */
export function sourceLabel(source: IdeaCard['source']): string {
  switch (source.kind) {
    case 'journal':
      return t('from the journal of {date}', { date: source.ref });
    case 'goal':
      return t('from a goal');
    case 'now':
      return t('from NOW.md');
    case 'dream':
      return t('from the dream of {date}', { date: source.ref });
    default:
      return t('from USER.md');
  }
}

/** What the personal section says when it has no ideas. */
export function emptyIdeasText(state: IdeasState): string {
  if (!state.enabled) return t('Ideas are off. Turn them on below.');
  if (state.auto === 'off') return t('No ideas yet. Select Refresh to get some from your recent chats and memory.');
  return t('No ideas yet. A new batch comes after each nightly reflection, or select Refresh now.');
}

/** Updated Today 04:31, or nothing before the first batch. */
export const updatedLabel = (state: IdeasState, zone?: string, now = Date.now()): string =>
  state.lastGeneratedAt ? t('Updated {time}', { time: whenLabel(state.lastGeneratedAt, zone, now) }) : '';

/** How many ideas the rail marks as new: none while ideas are off. */
export const ideasBadge = (state: IdeasState | undefined) => (state?.enabled ? state.newCount : 0);
