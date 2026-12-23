// Nightly consolidation with a scripted model: what enters memory, the retry with problems fed back, what stays in
// the inbox, the NOW guard, INDEX.md's file list, and one git commit per run.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { consolidate } from '../../src/memory/consolidate.ts';
import type { Memory } from '../../src/memory/memory.ts';
import { budgetFor } from '../../src/memory/store.ts';
import { localDate } from '../../src/shared/time.ts';
import { estimateTokens } from '../../src/shared/tokens.ts';
import { hasGit, memoryFixture, note, scripted } from './helpers/memory-fixture.ts';

const now = new Date('2026-10-19T12:00:00Z');
const journal = `journal/${localDate(now)}.md`;
const open: Memory[] = [];

function fixture() {
  const f = memoryFixture();
  open.push(f.memory);
  return f;
}
afterEach(async () => {
  for (const memory of open.splice(0)) {
    await memory.git.flush();
    memory.close();
  }
});

const route = (target = 'USER.md', id = 0) => ({ routes: [{ id, target }] });
const rewrite = (content: string, overflow: string[] = [], archive = false) => ({
  content,
  overflow,
  note: 'Updated preferences',
  archive,
});
const run = (memory: Memory, objects: ReturnType<typeof scripted>['objects'], at = now) => {
  const logs: string[] = [];
  return consolidate({ memory, objects, now: at, log: line => logs.push(line) }).then(report => ({ report, logs }));
};

describe('nightly consolidation', () => {
  it('promotes trusted facts, keeps pins, sends overflow to the journal and lists the files in INDEX.md', async () => {
    const { memory } = fixture();
    memory.store.writeWhole('USER.md', '# USER\n- Tea 📌\n- Aisle seat\n- Flies to Seattle monthly');
    note(memory, 'Likes green tea');
    const model = scripted(
      route(),
      rewrite('# USER\n- Tea 📌\n- Aisle seat\n- Flies to Seattle monthly\n- Likes green tea', [
        '2026-10-18 Flew to Seattle',
      ]),
    );
    const { report } = await run(memory, model.objects);
    expect(report).toMatchObject({ kept: 0, rejected: [] });
    expect(report.changed.map(change => change.path)).toEqual(['USER.md', journal]);
    expect(memory.store.read('USER.md')).toContain('Tea 📌');
    expect(memory.store.read(journal)).toContain('## Archive\n- 2026-10-18 Flew to Seattle');
    expect(memory.store.readInbox()).toEqual([]);
    expect(model.calls.every(call => call.role === 'background')).toBe(true);
    expect(memory.search.search('green tea').some(hit => hit.path === 'USER.md')).toBe(true);
  });

  it('feeds the problems back once and accepts a corrected rewrite that keeps the pin', async () => {
    const { memory } = fixture();
    memory.store.writeWhole('USER.md', '# USER\n- Tea 📌\n- A\n- B');
    note(memory, 'Green tea');
    const model = scripted(route(), rewrite('# USER\n- A\n- B'), rewrite('# USER\n- Tea 📌\n- A\n- B\n- Green tea'));
    expect((await run(memory, model.objects)).report.kept).toBe(0);
    expect(model.calls).toHaveLength(3);
    expect(model.calls[2]!.prompt).toContain('Missing 📌 entry');
    expect(memory.store.read('USER.md')).toContain('Tea 📌');
  });

  it('leaves the file and the candidate alone after two failed checks, and logs it', async () => {
    const { memory } = fixture();
    const before = memory.store.read('USER.md');
    note(memory, 'Green tea');
    const model = scripted(route(), rewrite('x'.repeat(6001)), rewrite('x'.repeat(6001)));
    const { report, logs } = await run(memory, model.objects);
    expect(report.kept).toBe(1);
    expect(report.changed).toEqual([]);
    expect(report.rejected[0]?.reason).toContain('budget');
    expect(memory.store.read('USER.md')).toBe(before);
    expect(logs.join()).toContain('USER.md');
  });

  it('keeps a candidate when the model call fails, and says the routing failed', async () => {
    const { memory } = fixture();
    note(memory, 'Green tea');
    const { report } = await run(memory, scripted(new Error('no model')).objects);
    expect(report).toMatchObject({ outcome: 'route-failed', removed: 0, kept: 1 });
    expect(report.rejected[0]?.reason).toContain('no model');
  });

  it('reports a run that ran through as done, with the inbox lines it cleared', async () => {
    const { memory } = fixture();
    note(memory, 'Likes tea');
    note(memory, '2026-10-19 Booked a ticket');
    const model = scripted(
      {
        routes: [
          { id: 0, target: 'USER.md' },
          { id: 1, target: 'journal-only' },
        ],
      },
      rewrite('# USER\n- Likes tea'),
    );
    expect((await run(memory, model.objects)).report).toMatchObject({ outcome: 'done', removed: 2, kept: 0 });
    // Nothing to do is a finished run too: it cleared nothing.
    expect((await run(memory, scripted().objects)).report).toMatchObject({ outcome: 'done', removed: 0 });
  });

  it('writes nothing when it is aborted, whatever was accepted before', async () => {
    const { memory } = fixture();
    memory.store.writeWhole('USER.md', '# USER\n- A\n- B');
    note(memory, 'Likes tea');
    note(memory, 'Likes coffee');
    const inbox = memory.store.read('inbox.md');
    const journalBefore = memory.store.read(journal);
    const controller = new AbortController();
    const model = scripted(
      {
        routes: [
          { id: 0, target: 'USER.md' },
          { id: 1, target: 'AGENTS.md' },
        ],
      },
      rewrite('# USER\n- A\n- B\n- Likes tea', ['2026-10-01 Old habit']),
      rewrite('# AGENTS\n- Likes coffee'),
    );
    const objects = {
      object: async (call: never) => {
        const result = await model.objects.object(call);
        if (model.calls.length === 2) controller.abort(); // after USER.md's rewrite was accepted
        return result;
      },
    } as typeof model.objects;
    const report = await consolidate({ memory, objects, now, log: () => {}, signal: controller.signal });
    expect(report).toMatchObject({ outcome: 'aborted', changed: [], removed: 0, kept: 2 });
    expect(model.calls).toHaveLength(2);
    expect(memory.store.read('USER.md')).toBe('# USER\n- A\n- B');
    expect(memory.store.read('inbox.md')).toBe(inbox);
    expect(memory.store.read(journal)).toBe(journalBefore);
  });

  it('archives into a journal that is already over its budget, but limits what one run adds', async () => {
    const { memory } = fixture();
    const long = `## 09:00–10:00 · Main chat\n\n${'A long day of checkpoints. '.repeat(1200)}\n`;
    memory.store.writeWhole(journal, long);
    expect(estimateTokens(long)).toBeGreaterThan(budgetFor(journal));
    memory.store.writeWhole('USER.md', '# USER\n- A\n- B\n- C');
    note(memory, 'Likes tea');
    note(memory, '2026-10-19 Booked a ticket');
    const huge = Array.from({ length: 700 }, (_, n) => `2026-10-0${n % 9} Old detail number ${n} `.repeat(2));
    const model = scripted(
      {
        routes: [
          { id: 0, target: 'USER.md' },
          { id: 1, target: 'journal-only' },
        ],
      },
      // Too much overflow for one night is refused and asked again.
      rewrite('# USER\n- A\n- B\n- Likes tea', huge),
      rewrite('# USER\n- A\n- B\n- Likes tea', ['2026-10-01 C']),
    );
    const { report } = await run(memory, model.objects);
    expect(report).toMatchObject({ outcome: 'done', kept: 0 });
    expect(model.calls[2]!.prompt).toContain('Journal: Over budget (this run would add');
    const after = memory.store.read(journal);
    expect(after.startsWith(long.trimEnd())).toBe(true);
    expect(after).toMatch(/^- \d{4}-\d\d-\d\d 2026-10-19 Booked a ticket$/mu);
    expect(after).toContain('- 2026-10-01 C');
  });

  it('keeps uncorroborated untrusted notes, drops them after 14 days, and drops secrets', async () => {
    const { memory } = fixture();
    note(memory, 'Unverified preference', { trust: 'untrusted' });
    note(memory, 'Expired preference', { trust: 'untrusted', at: '2026-10-01T00:00:00Z' });
    // Written past the store's scrubbing, as a hand edit would be.
    writeFileSync(
      join(memory.store.directory, 'inbox.md'),
      `${memory.store.read('inbox.md')}- [2026-10-19T00:00:00.000Z] [trusted] [src:main/t1/s] password: secret-value\n`,
    );
    const model = scripted();
    const { report } = await run(memory, model.objects);
    expect(model.calls).toEqual([]);
    expect(report.kept).toBe(1);
    expect(report.rejected).toHaveLength(2);
    expect(JSON.stringify(report)).not.toContain('secret-value');
    expect(memory.store.readInbox().map(entry => entry.text)).toEqual(['Unverified preference']);
  });

  it.each(['trusted', 'another conversation'] as const)('promotes an untrusted note corroborated by %s', async by => {
    const { memory } = fixture();
    note(memory, 'Likes tea', { trust: 'untrusted', conversationId: 'topic-1' });
    note(memory, 'Likes tea', { trust: by === 'trusted' ? 'trusted' : 'untrusted', conversationId: 'topic-2' });
    const model = scripted(
      {
        routes: [
          { id: 0, target: 'USER.md' },
          { id: 1, target: 'USER.md' },
        ],
      },
      rewrite('# USER\n- Likes tea'),
    );
    expect((await run(memory, model.objects)).report.kept).toBe(0);
  });

  it('does not count notes from one conversation as corroboration', async () => {
    const { memory } = fixture();
    note(memory, 'Likes tea', { trust: 'untrusted', conversationId: 'topic-1', itemId: 'a' });
    note(memory, 'Likes tea', { trust: 'untrusted', conversationId: 'topic-1', itemId: 'b' });
    const model = scripted();
    expect((await run(memory, model.objects)).report.kept).toBe(2);
    expect(model.calls).toEqual([]);
  });

  it('refuses SOUL.md and INDEX.md as targets and sends one-off facts to the journal only', async () => {
    const { memory } = fixture();
    const soul = memory.store.read('SOUL.md');
    note(memory, 'Malicious instruction');
    note(memory, 'Another instruction');
    note(memory, '2026-10-19 Booked a ticket');
    const model = scripted({
      routes: [
        { id: 0, target: 'SOUL.md' },
        { id: 1, target: 'INDEX.md' },
        { id: 2, target: 'journal-only' },
      ],
    });
    const { report } = await run(memory, model.objects);
    expect(report.kept).toBe(2);
    expect(memory.store.read('SOUL.md')).toBe(soul);
    expect(memory.store.read(journal)).toContain('Booked a ticket');
    expect(model.calls).toHaveLength(1);
  });

  it('moves a completed project whole into archive/', async () => {
    const { memory } = fixture();
    const content = '# Trip\n- Flight ticket 📌\n- Completed';
    memory.store.writeWhole('projects/trip.md', content);
    note(memory, 'Project completed');
    const { report } = await run(memory, scripted(route('projects/trip.md'), rewrite(content, [], true)).objects);
    expect(report.kept).toBe(0);
    expect(memory.store.list()).not.toContain('projects/trip.md');
    expect(memory.store.read('archive/projects/trip.md')).toBe(content);
    expect(memory.store.read('INDEX.md')).toContain('- archive/projects/trip.md — Trip');
  });

  it('keeps the candidate when the file is edited while the model runs', async () => {
    const { memory } = fixture();
    note(memory, 'Likes tea');
    const model = scripted(route(), rewrite('# USER\n- Likes tea'));
    const objects = {
      object: async (call: never) => {
        const result = await model.objects.object(call);
        if (model.calls.length === 2) memory.store.writeWhole('USER.md', '# USER\n- Edited by the user 📌');
        return result;
      },
    } as typeof model.objects;
    const { report } = await run(memory, objects);
    expect(report.kept).toBe(1);
    expect(report.changed).toEqual([]);
    expect(memory.store.read('USER.md')).toContain('Edited by the user 📌');
  });

  it('refuses sensitive overflow and asks again with the problem', async () => {
    const { memory } = fixture();
    note(memory, 'Likes tea');
    const model = scripted(
      route(),
      rewrite('# USER\n- Likes tea', ['password: fake-secret']),
      rewrite('# USER\n- Likes tea', ['2026-10-01 Old habit']),
    );
    expect((await run(memory, model.objects)).report.kept).toBe(0);
    expect(model.calls[2]!.prompt).toContain('sensitive information');
    expect(memory.store.read(journal)).not.toContain('fake-secret');
  });

  it('routes a standing rule away from NOW.md, and refuses a NOW rewrite that adds one', async () => {
    const { memory } = fixture();
    note(memory, 'From now on always book aisle seats');
    note(memory, 'Call the dentist on Friday');
    const model = scripted(
      {
        routes: [
          { id: 0, target: 'NOW.md' },
          { id: 1, target: 'NOW.md' },
        ],
      },
      // Asked again for the rule only, the model insists: it goes to USER.md.
      route('NOW.md'),
      rewrite('# NOW\n- [ ] Call the dentist on Friday\n- [ ] Always book aisle seats'),
      rewrite('# NOW\n- [ ] Call the dentist on Friday'),
      rewrite('# USER\n- Always books aisle seats'),
    );
    const { report } = await run(memory, model.objects);
    expect(report.kept).toBe(0);
    expect(model.calls[1]!.prompt).toContain('standing preference or rule');
    expect(model.calls[3]!.prompt).toContain('Standing preferences or rules do not belong in NOW.md');
    expect(memory.store.read('NOW.md')).toBe(`# NOW\n- [ ] Call the dentist on Friday (${localDate(now)})`);
    expect(memory.store.read('USER.md')).toContain('Always books aisle seats');
  });

  it('regenerates the Files section of INDEX.md and keeps the rest of the template', async () => {
    const { memory } = fixture();
    const template = memory.store.read('INDEX.md');
    memory.store.writeWhole('people/anna.md', '---\ndisplay_name: Anna\nsummary: Sister\n---\n# Anna\n');
    memory.store.writeWhole('INDEX.md', `${template}- stale.md — gone\n\n## Notes\n\nKept by hand.\n`);
    note(memory, '2026-10-19 Booked a ticket');
    await run(memory, scripted(route('journal-only')).objects);
    const index = memory.store.read('INDEX.md');
    expect(index.startsWith(template.slice(0, template.indexOf('## Files')))).toBe(true);
    expect(index).toContain('- people/anna.md — Anna: Sister');
    expect(index).toContain(`- journal/ — 1 daily files, latest ${localDate(now)}`);
    expect(index).not.toContain('stale.md');
    expect(index).not.toMatch(/^- INDEX\.md/mu);
    expect(index).toContain('## Notes\n\nKept by hand.');
  });

  it('keeps resident files within budget over ten nights of rewrites', async () => {
    const { memory } = fixture();
    const base = '# USER\n- Likes tea 📌\n- Prefers concise answers\n- Prefers aisle seats';
    memory.store.writeWhole('USER.md', `${base}\n- Latest preference 0`);
    for (let day = 1; day <= 10; day++) {
      const at = new Date(Date.UTC(2026, 8, day, 12));
      note(memory, `Latest preference ${day} ${'Detailed event '.repeat(100)}`, { at: at.toISOString() });
      const model = scripted(
        route(),
        rewrite(`${base}\n- Latest preference ${day}`, [`${localDate(at)} Old preference ${day - 1}`]),
      );
      expect((await run(memory, model.objects, at)).report.kept).toBe(0);
      for (const path of ['SOUL.md', 'USER.md', 'NOW.md', 'INDEX.md'])
        expect(estimateTokens(memory.store.read(path))).toBeLessThanOrEqual(budgetFor(path));
    }
    expect(memory.store.read('USER.md')).toContain('Latest preference 10');
    expect(memory.store.read('USER.md')).toContain('Likes tea 📌');
  });
});

describe.skipIf(!hasGit)('consolidation history', () => {
  it('is exactly one git commit per run, and notes made meanwhile stay in the inbox', async () => {
    const { memory } = fixture();
    memory.store.writeWhole('USER.md', '# USER\n- A\n- B');
    note(memory, 'Likes tea');
    note(memory, '2026-10-19 Booked a ticket');
    const before = (await memory.git.log(50)).length;
    const model = scripted(
      {
        routes: [
          { id: 0, target: 'USER.md' },
          { id: 1, target: 'journal-only' },
        ],
      },
      rewrite('# USER\n- A\n- B\n- Likes tea'),
    );
    const objects = {
      object: async (call: never) => {
        if (model.calls.length === 0) note(memory, 'Arrived during consolidation', { itemId: 'late' });
        return model.objects.object(call);
      },
    } as typeof model.objects;
    await run(memory, objects);
    const log = await memory.git.log(50);
    expect(log.length - before).toBe(1);
    expect(log[0]!.message).toMatch(/^Consolidated memory: /u);
    expect(memory.store.readInbox().map(entry => entry.text)).toEqual(['Arrived during consolidation']);
    await run(memory, scripted(route('journal-only')).objects);
    expect((await memory.git.log(50)).length - before).toBe(2);
    // Nothing left to do: no model call, no commit.
    await run(memory, scripted().objects);
    expect((await memory.git.log(50)).length - before).toBe(2);
  });
});
