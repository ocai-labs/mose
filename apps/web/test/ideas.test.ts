// The Ideas page's wording and state: the pushed state, the catalogue in its groups and in the page's language (the
// same English as the host's catalogue), the refresh button, where an idea came from, and the host's texts.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CatalogueIdea, IdeasState } from '@mose/protocol';
import { describe, expect, it } from 'vitest';
import { INITIAL_IDEAS, ideasReducer } from '@/lib/connection/ideas.ts';
import { setLocale } from '@/lib/i18n.ts';
import { catalogueText, ideaHostText } from '@/lib/idea-texts.ts';
import { canRefresh, emptyIdeasText, groupCatalogue, refreshLabel, sourceLabel } from '@/lib/ideas.ts';

const STATE: IdeasState = {
  enabled: true,
  auto: 'daily',
  count: 4,
  ideas: [],
  catalogue: [],
  newCount: 0,
  manualLeft: 2,
  manualPerDay: 3,
  generating: false,
};

describe('ideas', () => {
  it('take the state the host pushes or answers with', () => {
    const pushed = ideasReducer(INITIAL_IDEAS, { t: 'agent.ideas', ...STATE });
    expect(pushed.state).toEqual(STATE);
    const answered = ideasReducer(pushed, { t: 'ideas.state', requestId: 'r1', ideas: { ...STATE, count: 2 } });
    expect(answered.state?.count).toBe(2);
    expect(ideasReducer(pushed, { t: 'chat.topics', topics: [] })).toBe(pushed);
  });

  it('group the catalogue in order, leaving out a group that was all dismissed', () => {
    const entry = (id: string, category: CatalogueIdea['category']): CatalogueIdea => ({
      id,
      category,
      title: id,
      what: '',
      prompt: '',
      liked: false,
      started: false,
    });
    const groups = groupCatalogue([entry('s', 'shopping'), entry('p', 'productivity'), entry('p2', 'productivity')]);
    expect(groups.map(group => [group.category, group.entries.length])).toEqual([
      ['productivity', 2],
      ['shopping', 1],
    ]);
  });

  it('refresh while ideas are on, none are being made and some refreshes are left', () => {
    expect(canRefresh(STATE)).toBe(true);
    expect(refreshLabel(STATE)).toBe('Refresh · 2 left today');
    expect(canRefresh({ ...STATE, manualLeft: 0 })).toBe(false);
    expect(refreshLabel({ ...STATE, manualLeft: 0 })).toBe('No refreshes left today');
    expect(canRefresh({ ...STATE, generating: true })).toBe(false);
    expect(emptyIdeasText({ ...STATE, enabled: false })).toMatch(/off/);
    expect(sourceLabel({ kind: 'journal', ref: '2026-12-10', label: 'Journal 2026-12-10' })).toBe(
      'from the journal of 2026-12-10',
    );
  });

  it('word the catalogue and the host’s notes in the page’s language', () => {
    const host = { title: 'x', what: 'y', prompt: 'z' };
    expect(catalogueText('nope', host)).toBe(host);
    setLocale('zh');
    try {
      expect(catalogueText('shop-price-watch', host).title).toBe('等一个降价');
      expect(ideaHostText('No such idea.')).toBe('没有这条灵感。');
      expect(ideaHostText('Something else.')).toBe('Something else.');
    } finally {
      setLocale('en');
    }
  });

  it('have the host’s catalogue, word for word', () => {
    const host = readFileSync(join(import.meta.dirname, '../../host/src/ideas/catalogue.ts'), 'utf8');
    const entries = [
      ...host.matchAll(/id: '([^']+)',[\s\S]*?title: '([^']*)',[\s\S]*?what:\s*'([^']*)',\s*prompt:\s*'([^']*)'/g),
    ];
    expect(entries).toHaveLength(20);
    for (const [, id, title, what, prompt] of entries)
      expect(catalogueText(id!, { title: '', what: '', prompt: '' }), id).toEqual({ title, what, prompt });
  });
});
