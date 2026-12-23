import { utimesSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AgentIdentity, LAST_CONSOLIDATION } from '../../src/memory/identity.ts';
import { memoryFixture } from './helpers/memory-fixture.ts';

function setup() {
  const { memory } = memoryFixture();
  const meta = new Map<string, string>();
  const identity = new AgentIdentity(memory.store, {
    get: key => meta.get(key),
    set: (key, value) => meta.set(key, value),
  });
  return { memory, meta, identity };
}

describe('the Identity tab', () => {
  it('keeps the birthday from the first read, even when SOUL.md changes later', () => {
    const { memory, identity } = setup();
    const born = identity.identity().bornAt;
    expect(born).toMatch(/^\d{4}-\d\d-\d\dT/);
    utimesSync(memory.store.resolvePath('SOUL.md'), new Date('2030-01-01'), new Date('2030-01-01'));
    expect(identity.identity().bornAt).toBe(born);
  });

  it('dates memory by its newest file other than SOUL.md', () => {
    const { memory, identity } = setup();
    for (const path of memory.store.list())
      utimesSync(memory.store.resolvePath(path), new Date('2026-12-01'), new Date('2026-12-01'));
    utimesSync(memory.store.resolvePath('SOUL.md'), new Date('2026-12-09'), new Date('2026-12-09'));
    utimesSync(memory.store.resolvePath('USER.md'), new Date('2026-12-05'), new Date('2026-12-05'));
    expect(identity.identity().memoryUpdatedAt).toBe(new Date('2026-12-05').toISOString());
  });

  it('counts the inbox and shows no consolidation before the first one', () => {
    const { memory, identity } = setup();
    memory.store.appendInbox({
      at: '2026-12-07T08:00:00.000Z',
      trust: 'trusted',
      conversationId: 'main',
      turnId: 't1',
      itemId: 'i1',
      text: 'The dentist is on Friday.',
    });
    const now = identity.identity();
    expect(now.inboxCount).toBe(1);
    expect(now.consolidation).toBeUndefined();
  });

  it('shows the last finished consolidation with its report, and ignores runs that did not finish', () => {
    const { meta, identity } = setup();
    meta.set(LAST_CONSOLIDATION, '2026-12-07T04:00:00.000Z');
    expect(identity.identity().consolidation).toEqual({ at: '2026-12-07T04:00:00.000Z' });

    const rejected = [
      {
        entry: { at: '', trust: 'trusted' as const, conversationId: '', turnId: '', itemId: '', text: 'x' },
        reason: 'no',
      },
    ];
    identity.consolidated({
      outcome: 'aborted',
      changed: [{ path: 'NOW.md', note: 'Half done' }],
      kept: 0,
      rejected: [],
    });
    expect(identity.identity().consolidation?.report).toBeUndefined();

    identity.consolidated({
      outcome: 'done',
      changed: [{ path: 'USER.md', note: 'Added the dentist.' }],
      kept: 2,
      rejected,
    });
    expect(identity.identity().consolidation).toEqual({
      at: '2026-12-07T04:00:00.000Z',
      report: { changed: [{ path: 'USER.md', note: 'Added the dentist.' }], kept: 2, rejected: 1 },
    });
  });

  it('drops a stored report it cannot read', () => {
    const { meta, identity } = setup();
    meta.set(LAST_CONSOLIDATION, '2026-12-07T04:00:00.000Z');
    meta.set('memory_last_report', '{"changed":"nope"}');
    expect(identity.identity().consolidation).toEqual({ at: '2026-12-07T04:00:00.000Z' });
  });
});
