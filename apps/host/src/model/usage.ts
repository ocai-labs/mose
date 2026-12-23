// Settings → Usage: this app's tokens, one row per model call (a turn's every step, every hidden call: titles,
// checkpoints, summaries, consolidation), and speech input, one row per transcribed utterance, in
// <stateDir>/usage.jsonl. A row names the use whose model made the call (chat, browser, background; stt for speech),
// the service (its id) and the model; rows written before uses were kept have none and count as unclassified. Rows
// older than 7 days are dropped: when the log opens, and at most once an hour as rows are added. Totals: the last 5
// hours, today (from local midnight) and the last 7 days; turns counts the agent's turns (a hidden call adds tokens,
// not a turn), once per use and per model.
import { appendFileSync, chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type {
  SpeechTotals,
  TokenTotals,
  UsageByUse,
  UsageModelTotals,
  UsageState,
  Use,
  UseTotals,
} from '@mose/protocol';
import type { LanguageModelUsage } from 'ai';
import { localDate } from '../shared/time.ts';

/** One model call's tokens. cached: input tokens read from the provider's cache; reasoning: output spent thinking. */
export interface TokenUse {
  input: number;
  cached: number;
  output: number;
  reasoning: number;
}

/** The uses a model call is made for. */
export type ModelUse = Exclude<Use, 'stt'>;

/** Whose model made a call: the use, the service's id (absent: not known, a fixed model in tests) and the model's id. */
export interface UsageSource {
  use: ModelUse;
  service?: string | undefined;
  model: string;
}

/** One model call's row. use, service and model are absent from rows written before they were recorded. */
export interface TokenRow extends TokenUse {
  /** Epoch ms. */
  at: number;
  /** The turn the call belongs to; absent for a hidden call. */
  turn?: string;
  use?: ModelUse;
  service?: string;
  model?: string;
}

/** One transcribed utterance: ms of audio, on the service (its id) and model speech input used. */
export interface SpeechRow {
  at: number;
  use: 'stt';
  service?: string;
  model: string;
  ms: number;
}

export type UsageRow = TokenRow | SpeechRow;

const HOUR = 3_600_000;
export const KEEP_MS = 7 * 24 * HOUR;
const PRUNE_EVERY_MS = HOUR;
const WINDOWS = ['last5h', 'today', 'last7d'] as const;
type Window = (typeof WINDOWS)[number];
const MODEL_USES = ['chat', 'browser', 'background'] as const satisfies readonly ModelUse[];

const count = (value: number | undefined) =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;

const isSpeech = (row: UsageRow): row is SpeechRow => row.use === 'stt';

/** The AI SDK's usage for one call, as a row counts it. */
export function tokenUse(usage: Partial<LanguageModelUsage> | undefined): TokenUse {
  return {
    input: count(usage?.inputTokens),
    cached: count(usage?.inputTokenDetails?.cacheReadTokens),
    output: count(usage?.outputTokens),
    reasoning: count(usage?.outputTokenDetails?.reasoningTokens),
  };
}

export const emptyTotals = (): TokenTotals => ({ input: 0, cached: 0, output: 0, reasoning: 0, turns: 0 });

/** Totals that count each turn once. */
class Tally {
  readonly totals = emptyTotals();
  readonly #turns = new Set<string>();

  add(row: TokenRow) {
    this.totals.input += row.input;
    this.totals.cached += row.cached;
    this.totals.output += row.output;
    this.totals.reasoning += row.reasoning;
    if (row.turn) this.#turns.add(row.turn);
    this.totals.turns = this.#turns.size;
  }
}

/** The windows `row` falls in at `now` (none for a row in the future or past the 7 days). */
function windowsOf(at: number, now: number, today: string, zone: string | undefined): Window[] {
  if (at > now || at < now - KEEP_MS) return [];
  return WINDOWS.filter(name => {
    if (name === 'last5h') return at >= now - 5 * HOUR;
    // A calendar day is at most 25 hours long (a DST change); the date check does the rest.
    if (name === 'today') return at >= now - 25 * HOUR && localDate(at, zone) === today;
    return true;
  });
}

/** The three windows at `now`: 5 hours and 7 days elapsed, and today's calendar day in `zone`. */
export function totalUsage(rows: readonly UsageRow[], now: number, zone?: string): UsageState['tokens'] {
  const tallies = { last5h: new Tally(), today: new Tally(), last7d: new Tally() };
  const today = localDate(now, zone);
  for (const row of rows) {
    if (isSpeech(row)) continue;
    for (const name of windowsOf(row.at, now, today, zone)) tallies[name].add(row);
  }
  return { last5h: tallies.last5h.totals, today: tallies.today.totals, last7d: tallies.last7d.totals };
}

/** A model's line in a breakdown, by service id and model id. */
const modelKey = (service: string | undefined, model: string) => `${service ?? ''}\n${model}`;

/** One window's usage by use as it is gathered. */
class WindowTally {
  readonly uses = {
    chat: { all: new Tally(), models: new Map<string, { source: UsageSource; tally: Tally }>() },
    browser: { all: new Tally(), models: new Map<string, { source: UsageSource; tally: Tally }>() },
    background: { all: new Tally(), models: new Map<string, { source: UsageSource; tally: Tally }>() },
  };
  readonly unclassified = new Tally();
  readonly speech = {
    ms: 0,
    count: 0,
    models: new Map<string, { service?: string; model: string; ms: number; count: number }>(),
  };

  add(row: UsageRow) {
    if (isSpeech(row)) {
      this.speech.ms += row.ms;
      this.speech.count += 1;
      const key = modelKey(row.service, row.model);
      const line = this.speech.models.get(key) ?? {
        ...(row.service ? { service: row.service } : {}),
        model: row.model,
        ms: 0,
        count: 0,
      };
      line.ms += row.ms;
      line.count += 1;
      this.speech.models.set(key, line);
      return;
    }
    if (!row.use || !row.model) return this.unclassified.add(row);
    const use = this.uses[row.use];
    use.all.add(row);
    const key = modelKey(row.service, row.model);
    const line = use.models.get(key) ?? {
      source: { use: row.use, service: row.service, model: row.model },
      tally: new Tally(),
    };
    line.tally.add(row);
    use.models.set(key, line);
  }

  result(preset: (service: string) => string | undefined): UsageByUse {
    const named = (service: string | undefined) => {
      const known = service ? preset(service) : undefined;
      return { ...(service ? { service } : {}), ...(known ? { preset: known } : {}) };
    };
    const use = (name: ModelUse): UseTotals => {
      const { all, models } = this.uses[name];
      const lines: UsageModelTotals[] = [...models.values()].map(({ source, tally }) => ({
        ...tally.totals,
        ...named(source.service),
        model: source.model,
      }));
      lines.sort((a, b) => b.input + b.output - (a.input + a.output));
      return { ...all.totals, models: lines };
    };
    const stt: SpeechTotals = {
      ms: this.speech.ms,
      count: this.speech.count,
      models: [...this.speech.models.values()]
        .map(({ service, model, ms, count }) => ({ ...named(service), model, ms, count }))
        .sort((a, b) => b.ms - a.ms),
    };
    return {
      chat: use('chat'),
      browser: use('browser'),
      background: use('background'),
      unclassified: this.unclassified.totals,
      stt,
    };
  }
}

/**
 * The three windows by use, then by service and model; `preset` names a service still connected (absent: removed).
 * Rows without a use (written before uses were recorded) count as unclassified.
 */
export function usageByUse(
  rows: readonly UsageRow[],
  now: number,
  zone?: string,
  preset: (service: string) => string | undefined = () => undefined,
): NonNullable<UsageState['byUse']> {
  const tallies = { last5h: new WindowTally(), today: new WindowTally(), last7d: new WindowTally() };
  const today = localDate(now, zone);
  for (const row of rows) for (const name of windowsOf(row.at, now, today, zone)) tallies[name].add(row);
  return {
    last5h: tallies.last5h.result(preset),
    today: tallies.today.result(preset),
    last7d: tallies.last7d.result(preset),
  };
}

const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);

/** A row read back from the file; undefined for anything else (a torn last line). */
function parseRow(line: string): UsageRow | undefined {
  try {
    const value = JSON.parse(line) as Record<string, unknown> | null;
    const at = value?.at;
    if (!value || typeof at !== 'number' || !Number.isFinite(at)) return undefined;
    const service = text(value.service);
    const model = text(value.model);
    if (value.use === 'stt') {
      if (!model) return undefined;
      return { at, use: 'stt', ...(service ? { service } : {}), model, ms: count(value.ms as number) };
    }
    const use = MODEL_USES.find(name => name === value.use);
    const turn = text(value.turn);
    return {
      at,
      ...(turn ? { turn } : {}),
      // A use without a model is not one the page can show: the row is unclassified.
      ...(use && model ? { use, ...(service ? { service } : {}), model } : {}),
      input: count(value.input as number),
      cached: count(value.cached as number),
      output: count(value.output as number),
      reasoning: count(value.reasoning as number),
    };
  } catch {
    return undefined;
  }
}

export interface UsageLogOptions {
  /** <stateDir>/usage.jsonl. */
  file: string;
  log(line: string): void;
  /** The clock (tests). */
  now?(): number;
  /** The user's time zone for "today" (default: the process's). */
  zone?(): string;
}

export class UsageLog {
  readonly #options: UsageLogOptions;
  /** The last 7 days, oldest first. */
  #rows: UsageRow[] = [];
  #prunedAt = 0;

  constructor(options: UsageLogOptions) {
    this.#options = options;
    let lines: string[] = [];
    try {
      lines = readFileSync(options.file, 'utf8').split('\n');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') options.log('[usage] usage.jsonl could not be read');
    }
    const rows = lines.filter(line => line.trim()).map(parseRow);
    this.#rows = rows.filter((row): row is UsageRow => row !== undefined).sort((a, b) => a.at - b.at);
    // Anything dropped (old rows, unreadable lines) leaves the file now.
    if (this.#prune() || this.#rows.length !== rows.length) this.#rewrite();
  }

  #now() {
    return this.#options.now?.() ?? Date.now();
  }

  /**
   * One model call's tokens, made with `source`'s model, in `turn` (absent: a hidden call); a call that used none is
   * not kept. Never throws (usage must not fail a turn).
   */
  record(use: TokenUse, source: UsageSource, turn?: string): void {
    if (!use.input && !use.output) return;
    const { service, model } = source;
    const { input, cached, output, reasoning } = use;
    this.#add({
      at: this.#now(),
      ...(turn ? { turn } : {}),
      use: source.use,
      ...(service ? { service } : {}),
      model,
      input,
      cached,
      output,
      reasoning,
    });
  }

  /** One utterance speech input transcribed: `ms` of audio on `service` and `model`. Never throws. */
  speech({ service, model, ms }: { service?: string | undefined; model: string; ms: number }): void {
    this.#add({ at: this.#now(), use: 'stt', ...(service ? { service } : {}), model, ms: count(ms) });
  }

  #add(row: UsageRow) {
    this.#rows.push(row);
    try {
      if (this.#now() - this.#prunedAt >= PRUNE_EVERY_MS && this.#prune()) this.#rewrite();
      else {
        mkdirSync(dirname(this.#options.file), { recursive: true, mode: 0o700 });
        appendFileSync(this.#options.file, `${JSON.stringify(row)}\n`, { mode: 0o600 });
      }
    } catch (error) {
      this.#options.log(`[usage] ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** usage.get's tokens. */
  totals(): UsageState['tokens'] {
    return totalUsage(this.#rows, this.#now(), this.#options.zone?.());
  }

  /** usage.get: the totals, and the same by use, service and model (`services`: those connected now, by preset). */
  state(services: readonly { id: string; preset: string }[] = []): Pick<UsageState, 'tokens' | 'byUse'> {
    const now = this.#now();
    const zone = this.#options.zone?.();
    const presets = new Map(services.map(service => [service.id, service.preset]));
    return {
      tokens: totalUsage(this.#rows, now, zone),
      byUse: usageByUse(this.#rows, now, zone, service => presets.get(service)),
    };
  }

  /** Drops rows older than 7 days; whether any went. */
  #prune(): boolean {
    const now = this.#now();
    this.#prunedAt = now;
    const keep = this.#rows.findIndex(row => row.at >= now - KEEP_MS);
    const dropped = keep < 0 ? this.#rows.length : keep;
    if (!dropped) return false;
    this.#rows = keep < 0 ? [] : this.#rows.slice(keep);
    return true;
  }

  /** The kept rows replace the file. */
  #rewrite() {
    const { file } = this.#options;
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const temporary = `${file}.${process.pid}.tmp`;
      try {
        writeFileSync(temporary, this.#rows.map(row => `${JSON.stringify(row)}\n`).join(''), { mode: 0o600 });
        renameSync(temporary, file);
      } catch (error) {
        rmSync(temporary, { force: true });
        throw error;
      }
      try {
        chmodSync(file, 0o600);
      } catch {
        /* NTFS uses the profile ACL */
      }
    } catch (error) {
      this.#options.log(`[usage] ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
