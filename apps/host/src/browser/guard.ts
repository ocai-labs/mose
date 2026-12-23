// The browser container restarts an exited Chromium by itself (with backoff); a hung one, or one that does not come
// back, stays dead until someone acts. The guard probes it after a failed browser call: one that answers again within
// recoverMs recovered by itself (no crash counted, no restart); otherwise it restarts it, and breaks two loops:
// - a site that crashed the browser `siteLimit` times within `siteWindowMs` is not opened again until then;
// - after `restartLimit` restarts within `restartWindowMs`, it stops restarting until that window passes.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface BrowserGuardOptions {
  /** True while Chromium answers CDP. */
  probe(): Promise<boolean>;
  /** Restarts the browser; true once it answers again. */
  restart(): Promise<boolean>;
  /** Where crashes and blocked sites persist, so a host restart does not reopen a crashing site. */
  file?: string;
  now?: () => number;
  log?: (line: string) => void;
  siteLimit?: number;
  siteWindowMs?: number;
  restartLimit?: number;
  restartWindowMs?: number;
  /** How long a dead browser may take to come back by itself before it counts as a crash (default 8 s). */
  recoverMs?: number;
  recoverPollMs?: number;
  /** A probe that found the browser alive is not repeated sooner than this. */
  probeIntervalMs?: number;
}
export interface Crash {
  at: number;
  site?: string;
}
export interface SiteBlock {
  site: string;
  crashes: number;
  until: number;
}
export type GuardEvent =
  | { kind: 'restarted'; site?: string; block?: SiteBlock }
  | { kind: 'restart-failed'; site?: string; block?: SiteBlock }
  | { kind: 'gave-up'; restarts: number; until: number }
  /** The user closed Chromium while they held the browser: reopened, and not a crash. */
  | { kind: 'reopened' }
  /** Chromium came back by itself (the container restarts it): the runner reconnects; no crash counted. */
  | { kind: 'recovered' };

/** After a handback, a browser found dead this soon was closed by the user. */
const USER_CLOSE_GRACE_MS = 30_000;
const HOUR = 3_600_000;

/** The site a browser call works on: every browser tool but tab_list carries the current page URL. */
export function siteOf(args: unknown): string | undefined {
  const url = args && typeof args === 'object' ? (args as Record<string, unknown>).url : undefined;
  if (typeof url !== 'string') return undefined;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return parsed.hostname.toLowerCase().replace(/^www\./, '') || undefined;
  } catch {
    return undefined;
  }
}

export class BrowserGuard {
  readonly #options: BrowserGuardOptions;
  readonly #listeners = new Set<(event: GuardEvent) => void>();
  #crashes: Crash[] = [];
  #blocks = new Map<string, SiteBlock>();
  #restarts: number[] = [];
  #site: string | undefined;
  #checking: Promise<void> | undefined;
  #aliveAt = -Infinity;
  #deadAt = -Infinity;
  #gaveUpUntil = 0;
  #userHolds = false;
  #userReleasedAt = -Infinity;

  constructor(options: BrowserGuardOptions) {
    this.#options = options;
    this.#load();
  }

  get #now() {
    return (this.#options.now ?? Date.now)();
  }
  get #probeInterval() {
    return this.#options.probeIntervalMs ?? 15_000;
  }
  get #siteWindow() {
    return this.#options.siteWindowMs ?? 24 * HOUR;
  }

  subscribe(listener: (event: GuardEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** While the user holds the browser, and shortly after, a Chromium that is gone was closed by them. */
  setUserControl(holds: boolean) {
    if (this.#userHolds && !holds) this.#userReleasedAt = this.#now;
    this.#userHolds = holds;
  }

  /** A browser call is about to run: a crash during it is charged to its site. */
  noteCall(args: unknown) {
    this.#site = siteOf(args) ?? this.#site;
  }

  /** The block on the call's site, if it crashed the browser too often. */
  blocked(args: unknown): SiteBlock | undefined {
    const site = siteOf(args);
    const block = site ? this.#blocks.get(site) : undefined;
    if (!block) return undefined;
    if (block.until > this.#now) return block;
    this.#blocks.delete(block.site);
    this.#save();
    return undefined;
  }

  crashesSince(since: number): Crash[] {
    return this.#crashes.filter(crash => crash.at >= since);
  }

  /** Something failed: find out whether the browser is dead and, if so, restart it. One check at a time. */
  check(): Promise<void> {
    if (this.#checking) return this.#checking;
    if (this.#now - this.#aliveAt < this.#probeInterval) return Promise.resolve();
    this.#checking = this.#check()
      .catch(error => this.#options.log?.(`[browser] check failed: ${(error as Error).message}`))
      .finally(() => {
        this.#checking = undefined;
      });
    return this.#checking;
  }

  /** Until when the browser stays off after the guard gave up; undefined once that passed or Chromium answers again. */
  async off(): Promise<number | undefined> {
    if (this.#now >= this.#gaveUpUntil || this.#now - this.#aliveAt < this.#probeInterval) return undefined;
    // Probed at most once per interval, so refused calls do not each wait for a probe.
    if (this.#now - this.#deadAt < this.#probeInterval) return this.#gaveUpUntil;
    if (await this.#options.probe()) {
      this.#aliveAt = this.#now;
      return undefined;
    }
    this.#deadAt = this.#now;
    return this.#gaveUpUntil;
  }

  settled(): Promise<void> {
    return this.#checking ?? Promise.resolve();
  }

  async #check() {
    if (this.#now < this.#gaveUpUntil) return;
    if (await this.#options.probe()) {
      this.#aliveAt = this.#now;
      return;
    }
    if (this.#userHolds || this.#now - this.#userReleasedAt < USER_CLOSE_GRACE_MS) {
      // Closed by the user: reopen it, record no crash and use none of the restart budget.
      this.#site = undefined;
      const reopened = await this.#options.restart();
      this.#emit(reopened ? { kind: 'reopened' } : { kind: 'restart-failed' });
      return;
    }
    if (await this.#recovers()) {
      this.#aliveAt = this.#now;
      this.#options.log?.('[browser] came back by itself');
      this.#emit({ kind: 'recovered' });
      return;
    }
    const site = this.#site;
    const at = this.#now;
    this.#crashes.push({ at, ...(site ? { site } : {}) });
    const block = site ? this.#blockIfRepeated(site) : undefined;
    this.#save();
    this.#options.log?.(`[browser] not answering${site ? ` (last site ${site})` : ''}`);
    const window = this.#options.restartWindowMs ?? 30 * 60_000;
    const limit = this.#options.restartLimit ?? 3;
    this.#restarts = this.#restarts.filter(time => at - time < window);
    if (this.#restarts.length >= limit) {
      this.#gaveUpUntil = this.#restarts[0]! + window;
      this.#emit({ kind: 'gave-up', restarts: this.#restarts.length, until: this.#gaveUpUntil });
      return;
    }
    this.#restarts.push(at);
    this.#site = undefined;
    const restarted = await this.#options.restart();
    this.#options.log?.(`[browser] restart ${restarted ? 'done' : 'failed'}`);
    this.#emit({
      kind: restarted ? 'restarted' : 'restart-failed',
      ...(site ? { site } : {}),
      ...(block ? { block } : {}),
    });
  }

  /** Polls the probe for recoverMs: whether the browser answered again on its own. */
  async #recovers(): Promise<boolean> {
    const until = Date.now() + (this.#options.recoverMs ?? 8000);
    while (Date.now() < until) {
      await new Promise(next => setTimeout(next, this.#options.recoverPollMs ?? 1000));
      if (await this.#options.probe()) return true;
    }
    return false;
  }

  #blockIfRepeated(site: string): SiteBlock | undefined {
    const at = this.#now;
    const crashes = this.#crashes.filter(crash => crash.site === site && at - crash.at < this.#siteWindow).length;
    if (crashes < (this.#options.siteLimit ?? 2)) return undefined;
    const block = { site, crashes, until: at + this.#siteWindow };
    this.#blocks.set(site, block);
    this.#options.log?.(`[browser] ${site} blocked after ${crashes} crashes`);
    return block;
  }

  #emit(event: GuardEvent) {
    for (const listener of [...this.#listeners]) listener(event);
  }

  #load() {
    if (!this.#options.file) return;
    try {
      const data = JSON.parse(readFileSync(this.#options.file, 'utf8'));
      const now = this.#now;
      this.#crashes = (Array.isArray(data.crashes) ? data.crashes : [])
        .filter(
          (crash: any) =>
            Number.isFinite(crash?.at) &&
            now - crash.at < this.#siteWindow &&
            (crash.site === undefined || typeof crash.site === 'string'),
        )
        .map((crash: any) => ({ at: crash.at, ...(crash.site ? { site: crash.site } : {}) }));
      for (const block of Array.isArray(data.blocks) ? data.blocks : [])
        if (
          typeof block?.site === 'string' &&
          Number.isFinite(block.until) &&
          block.until > now &&
          Number.isInteger(block.crashes)
        )
          this.#blocks.set(block.site, { site: block.site, crashes: block.crashes, until: block.until });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        this.#options.log?.('[browser] crash record unreadable; starting empty');
    }
  }

  #save() {
    const file = this.#options.file;
    if (!file) return;
    const now = this.#now;
    this.#crashes = this.#crashes.filter(crash => now - crash.at < this.#siteWindow);
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(
        `${file}.tmp`,
        `${JSON.stringify({ crashes: this.#crashes, blocks: [...this.#blocks.values()] }, null, 2)}\n`,
        {
          mode: 0o600,
        },
      );
      renameSync(`${file}.tmp`, file);
    } catch {
      this.#options.log?.('[browser] crash record not saved');
    }
  }
}
