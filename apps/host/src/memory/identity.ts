// The agent as the Identity tab shows it (packages/protocol feed.ts): its name from SOUL.md, its birthday (kept in
// main's meta the first time it is read, from when SOUL.md was made), when the rest of memory last changed, the last
// consolidation with its report, the candidate notes waiting in the inbox, and the newest nightly reflection (dreams.ts).
import { statSync } from 'node:fs';
import type { Identity, ConsolidationReport as PageReport } from '@mose/protocol';
import type { ConsolidationReport } from './consolidate.ts';
import { dreamFiles, firstMoveOf } from './dreams.ts';
import type { MemoryStore } from './store.ts';

/** ISO time of the last consolidation that ran through (maintenance.ts reads it to decide the next run). */
export const LAST_CONSOLIDATION = 'memory_last_run';
const LAST_REPORT = 'memory_last_report';
const BORN_AT = 'agent_born_at';

export interface IdentityMeta {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
}

type IdentityStore = Pick<MemoryStore, 'resolvePath' | 'list' | 'read' | 'readInbox' | 'agentName'>;

export class AgentIdentity {
  readonly #store: IdentityStore;
  readonly #meta: IdentityMeta;

  constructor(store: IdentityStore, meta: IdentityMeta) {
    this.#store = store;
    this.#meta = meta;
  }

  identity(): Identity {
    const bornAt = this.#bornAt();
    const memoryUpdatedAt = this.#memoryUpdatedAt();
    const at = this.#meta.get(LAST_CONSOLIDATION);
    const report = this.#report();
    const dream = this.#dream();
    return {
      name: this.#store.agentName(),
      ...(bornAt ? { bornAt } : {}),
      ...(memoryUpdatedAt ? { memoryUpdatedAt } : {}),
      ...(at ? { consolidation: { at, ...(report ? { report } : {}) } } : {}),
      inboxCount: this.#store.readInbox().length,
      ...(dream ? { dream } : {}),
    };
  }

  /** The newest dated dream with the counts its frontmatter holds; undefined when there is none (or it was edited so
   * they no longer read). */
  #dream(): Identity['dream'] {
    const path = dreamFiles(this.#store.list()).at(-1);
    if (!path) return undefined;
    const text = this.#store.read(path);
    const field = (key: string) => Number(new RegExp(`^${key}:\\s*([\\d.]+)\\s*$`, 'mu').exec(text)?.[1] ?? Number.NaN);
    const userTurns = field('user_turns');
    const correctionFreeRate = field('correction_free_rate');
    if (!Number.isInteger(userTurns) || !(correctionFreeRate >= 0 && correctionFreeRate <= 1)) return undefined;
    const firstMove = firstMoveOf(text);
    return {
      date: path.slice('dreams/'.length, -'.md'.length),
      path,
      userTurns,
      correctionFreeRate,
      ...(firstMove ? { firstMove } : {}),
    };
  }

  /** A consolidation that ran through: its report, as the tab shows it, kept until the next one. */
  consolidated(report: Pick<ConsolidationReport, 'outcome' | 'changed' | 'kept' | 'rejected'>) {
    if (report.outcome !== 'done') return;
    const page: PageReport = { changed: report.changed, kept: report.kept, rejected: report.rejected.length };
    this.#meta.set(LAST_REPORT, JSON.stringify(page));
  }

  #bornAt(): string | undefined {
    const kept = this.#meta.get(BORN_AT);
    if (kept) return kept;
    const soul = this.#stat('SOUL.md');
    if (!soul) return undefined;
    const born = (soul.birthtimeMs > 0 ? soul.birthtime : soul.mtime).toISOString();
    this.#meta.set(BORN_AT, born);
    return born;
  }

  /** The newest change to any memory file but SOUL.md (the user's own, dated by the birthday instead). */
  #memoryUpdatedAt(): string | undefined {
    const times = this.#store
      .list()
      .filter(path => path !== 'SOUL.md')
      .map(path => this.#stat(path)?.mtimeMs ?? 0)
      .filter(time => time > 0);
    return times.length ? new Date(Math.max(...times)).toISOString() : undefined;
  }

  #report(): PageReport | undefined {
    const raw = this.#meta.get(LAST_REPORT);
    if (!raw) return undefined;
    try {
      const report = JSON.parse(raw) as PageReport;
      return Array.isArray(report.changed) && typeof report.kept === 'number' && typeof report.rejected === 'number'
        ? report
        : undefined;
    } catch {
      return undefined;
    }
  }

  #stat(path: string) {
    try {
      return statSync(this.#store.resolvePath(path));
    } catch {
      return undefined;
    }
  }
}
