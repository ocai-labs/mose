// Ideas (ideas/): the batch's inputs and checks, the nightly and manual batches and their limits, feedback, start,
// seen, the settings, and a file that does not read.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  type Candidate,
  checkIdeas,
  collectSources,
  type IdeaSources,
  neverPhrases,
  similar,
} from '../../src/ideas/batch.ts';
import { CATALOGUE } from '../../src/ideas/catalogue.ts';
import { IdeaError, Ideas } from '../../src/ideas/ideas.ts';
import type { ObjectCall, ObjectCaller } from '../../src/model/object.ts';

const SOURCES: IdeaSources = {
  today: '2026-12-11',
  journal: [{ date: '2026-12-10', text: '## 10:00 Trip\nThe user is planning Lisbon in March.' }],
  now: [{ ref: 'N1', text: 'Renew passport' }],
  goals: [{ id: 'goal_a', title: 'Buy example.com', category: 'finance' }],
  dream: { date: '2026-12-10', text: 'A calm day.' },
  user: 'Lives in Vancouver.',
  preferences: { tellMe: '', neverTell: 'crypto; weight loss' },
  signature: 's1',
};

const candidate = (over: Partial<Candidate> = {}): Candidate => ({
  title: 'Plan Lisbon days',
  what: 'Draft a three-day plan for Lisbon in March.',
  why: 'You mentioned the trip yesterday.',
  sourceKind: 'journal',
  sourceRef: '2026-12-10',
  category: 'interests',
  prompt: 'Help me plan three days in Lisbon in March.',
  ...over,
});

describe('a batch', () => {
  it('reads the journal, NOW, goals in progress, the latest dream and USER.md', () => {
    const files: Record<string, string> = {
      'NOW.md': '# NOW\n- [ ] Renew passport\n- [x] Done thing\n',
      'USER.md': 'Lives in Vancouver.',
      'dreams/2026-12-09.md': 'old',
      'dreams/2026-12-10.md': '---\ndate: 2026-12-10\n---\n# Dream\nA calm day.',
    };
    const store = { read: (path: string) => files[path] ?? '', list: () => Object.keys(files) };
    const journal = (date: string) => (date === '2026-12-10' ? '# 2026-12-10\n\n## 10:00 Trip\nLisbon in March.' : '');
    const goals = [
      { id: 'g1', title: 'A', category: 'finance', status: 'active', updatedAt: 'x' },
      { id: 'g2', title: 'B', category: 'health', status: 'done', updatedAt: 'x' },
    ];
    const sources = collectSources(store, journal, goals, '2026-12-11');
    expect(sources.journal).toEqual([{ date: '2026-12-10', text: '## 10:00 Trip\nLisbon in March.' }]);
    expect(sources.now).toEqual([{ ref: 'N1', text: 'Renew passport' }]);
    expect(sources.goals.map(goal => goal.id)).toEqual(['g1']);
    expect(sources.dream).toEqual({ date: '2026-12-10', text: '# Dream\nA calm day.' });
    expect(collectSources(store, journal, goals, '2026-12-11').signature).toBe(sources.signature);
    files['NOW.md'] = '- [ ] Something else';
    expect(collectSources(store, journal, goals, '2026-12-11').signature).not.toBe(sources.signature);
  });

  it('keeps ideas with a real source, and drops secrets, Never topics, rejected ones and duplicates', () => {
    const { ideas, dropped } = checkIdeas(
      [
        candidate(),
        candidate({ title: 'Plan Lisbon days again' }),
        candidate({ title: 'Watch example.com', sourceKind: 'goal', sourceRef: 'goal_a' }),
        candidate({ title: 'Track a day', sourceRef: '2026-01-01' }),
        candidate({ title: 'Buy crypto', what: 'Check crypto prices.' }),
        candidate({ title: 'Renew passport', sourceKind: 'now', sourceRef: 'n1' }),
        candidate({ title: 'Store a key', prompt: 'My key is sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789' }),
      ],
      { sources: SOURCES, count: 5, now: '2026-12-11T10:00:00Z', avoid: [], rejected: ['Renew my passport'] },
    );
    expect(ideas.map(idea => [idea.title, idea.source.label])).toEqual([
      ['Plan Lisbon days', 'Journal 2026-12-10'],
      ['Watch example.com', 'Goal: Buy example.com'],
    ]);
    expect(dropped).toEqual(['duplicate', 'no such source', 'a Never topic', 'rejected before', 'sensitive']);
    expect(neverPhrases('Never: crypto, 减肥；weight loss')).toContain('减肥');
    expect(similar('订 Lisbon 酒店', '订Lisbon酒店！')).toBe(true);
  });
});

function setup(answers: (Candidate[] | 'fail')[] = []) {
  const calls: ObjectCall<unknown>[] = [];
  const objects: ObjectCaller = {
    object: async <T>(call: ObjectCall<T>) => {
      calls.push(call as ObjectCall<unknown>);
      const next = answers.shift() ?? [];
      return next === 'fail' ? { failed: true as const, reason: 'down' } : { value: { ideas: next } as T };
    },
  };
  let clock = Date.parse('2026-12-11T10:00:00Z');
  let sources = SOURCES;
  let changes = 0;
  const file = join(mkdtempSync(join(tmpdir(), 'mose-ideas-')), 'ideas.json');
  const make = () =>
    new Ideas({
      file,
      objects,
      sources: () => sources,
      hasModel: () => true,
      changed: () => changes++,
      log: () => {},
      zone: () => 'UTC',
      now: () => clock,
    });
  return {
    ideas: make(),
    make,
    calls,
    file,
    answers,
    tick: (ms: number) => (clock += ms),
    setSources: (next: IdeaSources) => (sources = next),
    changes: () => changes,
  };
}

describe('ideas', () => {
  it('make a nightly batch once a day, and only when something is new', async () => {
    const t = setup([
      [candidate()],
      [candidate({ title: 'Watch example.com', sourceKind: 'goal', sourceRef: 'goal_a' })],
    ]);
    await t.ideas.nightly();
    expect(t.ideas.view().ideas.map(idea => idea.title)).toEqual(['Plan Lisbon days']);
    expect(t.calls[0]?.role).toBe('background');
    await t.ideas.nightly();
    expect(t.calls).toHaveLength(1);
    t.tick(86_400_000);
    await t.ideas.nightly();
    expect(t.calls).toHaveLength(1);
    t.setSources({ ...SOURCES, signature: 's2' });
    await t.ideas.nightly();
    expect(t.calls).toHaveLength(2);
    expect(t.ideas.view()).toMatchObject({ newCount: 1, generating: false });
    expect(t.ideas.view().ideas[0]?.title).toBe('Watch example.com');
  });

  it('refresh on the page at most three times a day, avoiding the current ideas', async () => {
    const t = setup([
      [candidate()],
      [candidate({ title: 'Renew passport', sourceKind: 'now', sourceRef: 'N1' })],
      'fail',
      [candidate({ title: 'Fourth' })],
    ]);
    await t.ideas.refresh();
    await t.ideas.refresh();
    expect(JSON.parse(t.calls[1]!.prompt).avoid.current).toEqual(['Plan Lisbon days']);
    await expect(t.ideas.refresh()).rejects.toThrow(/Could not make new ideas/);
    expect(t.ideas.view()).toMatchObject({ manualLeft: 0, note: 'The last batch of ideas failed.' });
    await expect(t.ideas.refresh()).rejects.toThrow(/No refreshes left today/);
    expect(t.calls).toHaveLength(3);
  });

  it('keep a liked idea through the next batch, hide a dismissed one for good, and record a start', async () => {
    const t = setup([
      [candidate(), candidate({ title: 'Renew passport', sourceKind: 'now', sourceRef: 'N1' })],
      [candidate({ title: 'Watch example.com', sourceKind: 'goal', sourceRef: 'goal_a' })],
    ]);
    await t.ideas.refresh();
    const [lisbon, passport] = t.ideas.view().ideas;
    t.ideas.feedback({ ideaId: lisbon!.id }, 'more_like_this');
    t.ideas.feedback({ ideaId: passport!.id }, 'not_interested');
    expect(t.ideas.view().ideas.map(idea => [idea.title, idea.state])).toEqual([['Plan Lisbon days', 'liked']]);
    await t.ideas.refresh();
    const prompt = JSON.parse(t.calls[1]!.prompt);
    expect(prompt.feedback).toEqual({
      liked: [{ title: 'Plan Lisbon days', category: 'interests', how: 'more like this' }],
      rejected: ['Renew passport'],
    });
    expect(t.ideas.view().ideas.map(idea => idea.title)).toEqual(['Watch example.com', 'Plan Lisbon days']);
    expect(t.ideas.start({ ideaId: lisbon!.id })).toEqual({
      prompt: 'Help me plan three days in Lisbon in March.',
      title: 'Plan Lisbon days',
    });
    expect(t.ideas.view().ideas[1]?.state).toBe('accepted');
    expect(() => t.ideas.start({ ideaId: passport!.id })).toThrow(IdeaError);
  });

  it('list the catalogue with what the user did, and hide a dismissed entry', () => {
    const t = setup();
    const entry = CATALOGUE[0]!;
    expect(t.ideas.view().catalogue).toHaveLength(CATALOGUE.length);
    t.ideas.start({ catalogId: entry.id });
    expect(t.ideas.view().catalogue[0]).toMatchObject({ id: entry.id, started: true, liked: false });
    t.ideas.feedback({ catalogId: entry.id }, 'not_interested');
    expect(t.ideas.view().catalogue.some(each => each.id === entry.id)).toBe(false);
    expect(() => t.ideas.start({ catalogId: 'nope' })).toThrow(/No such idea/);
  });

  it('stop counting as new once seen, keep their settings, and set aside a file that does not read', async () => {
    const t = setup([[candidate()]]);
    await t.ideas.refresh();
    expect(t.ideas.view().newCount).toBe(1);
    t.tick(1000);
    expect(t.ideas.seen().newCount).toBe(0);
    t.ideas.configure({ count: 2, auto: 'off' });
    expect(() => t.ideas.configure({ count: 20 })).toThrow(IdeaError);
    t.ideas.configure({ enabled: false });
    await expect(t.ideas.refresh()).rejects.toThrow(/turned off/);
    const again = t.make();
    expect(again.view()).toMatchObject({ enabled: false, auto: 'off', count: 2, newCount: 0 });
    expect(again.view().ideas).toHaveLength(1);
    writeFileSync(t.file, '{ broken');
    expect(t.make().view()).toMatchObject({ enabled: true, ideas: [] });
  });

  it('say there is not enough to go on when memory is empty', async () => {
    const t = setup();
    t.setSources({ ...SOURCES, journal: [], now: [], goals: [], dream: null, user: '' });
    await expect(t.ideas.refresh()).rejects.toThrow(/Not enough to go on/);
    expect(t.calls).toHaveLength(0);
  });
});
