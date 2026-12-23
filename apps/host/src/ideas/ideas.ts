// Ideas: a few personal "here is what else I can do for you" suggestions, plus the catalogue of common
// uses (catalogue.ts). The user starts one (its prompt goes to the main chat's composer), asks for more like it, or
// dismisses it; their choices shape the next batch, and a dismissed idea never comes back.
//
// Cost: one background model call per batch, never more.
//   - Nightly, after the dream, in memory's queue: at most one a maintenance day, and only when ideas and the daily
//     batch are on and something is new since the last batch (batch.ts's signature, plus the feedback count).
//   - Refresh on the page: at most POLICY.manualPerDay a maintenance day. It runs even when nothing is new: the
//     current ideas are passed as ones to avoid, so it differs.
// A failed call still counts, so a failing model is not called again and again.
//
// <stateDir>/ideas.json holds the ideas, the settings and the history, written whole and atomically (0600); a file that
// does not read is set aside. The page sends only ids: every prompt and limit is the host's.
import { chmodSync, copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { CatalogueIdea, IdeaCard, IdeaSettings, IdeasState } from '@mose/protocol';
import { IdeaCardSchema, IdeaSettingsSchema } from '@mose/protocol';
import { maintenanceDay } from '../memory/scheduler.ts';
import type { ObjectCaller } from '../model/object.ts';
import {
  batchPrompt,
  checkIdeas,
  emptySources,
  type FeedbackSummary,
  IDEAS_PROMPT,
  type IdeaSources,
  IdeasAnswerSchema,
  POLICY,
} from './batch.ts';
import { CATALOGUE, catalogueEntry } from './catalogue.ts';

export const IDEA_DEFAULTS: IdeaSettings = { enabled: true, auto: 'daily', count: 4 };
const MAX = { history: 200, feedback: 300, rejected: 200, generations: 60 };

type Target = { ideaId?: string | undefined; catalogId?: string | undefined };
type FeedbackKind = 'started' | 'more_like_this' | 'not_interested';

interface IdeasFile {
  version: 1;
  settings: IdeaSettings;
  ideas: IdeaCard[];
  /** Every idea shown, oldest first: the recent ones are not suggested again. */
  history: { title: string; at: string }[];
  feedback: { at: string; kind: FeedbackKind; ideaId?: string; catalogId?: string; title: string; category: string }[];
  /** Dismissed, kept apart so trimming the feedback never lets one back. */
  rejected: { title: string; at: string; ideaId?: string; catalogId?: string }[];
  generations: { at: string; day: string; trigger: 'nightly' | 'manual'; count: number; signature: string }[];
  /** When the page last showed the ideas; newer ones count as new. */
  seenAt?: string;
}

/** A refusal the page shows (a limit, an idea that is gone): its message is the reason. */
export class IdeaError extends Error {}

export interface IdeasDeps {
  /** <stateDir>/ideas.json. */
  file: string;
  objects: ObjectCaller;
  /** This batch's inputs, read now. */
  sources(today: string): IdeaSources;
  /** A model is set up. */
  hasModel(): boolean;
  /** The ideas changed: the pages get them again. */
  changed(): void;
  log(line: string): void;
  zone?(): string;
  now?(): number;
}

const empty = (): IdeasFile => ({
  version: 1,
  settings: { ...IDEA_DEFAULTS },
  ideas: [],
  history: [],
  feedback: [],
  rejected: [],
  generations: [],
});

export class Ideas {
  readonly #d: IdeasDeps;
  #file: IdeasFile;
  #generating = false;
  #note: string | undefined;

  constructor(deps: IdeasDeps) {
    this.#d = deps;
    this.#file = this.#load();
  }

  view(): IdeasState {
    const file = this.#file;
    const day = this.#day();
    const used = file.generations.filter(entry => entry.trigger === 'manual' && entry.day === day).length;
    const hidden = new Set(file.rejected.flatMap(entry => (entry.catalogId ? [entry.catalogId] : [])));
    const had = (id: string, kind: FeedbackKind) =>
      file.feedback.some(entry => entry.catalogId === id && entry.kind === kind);
    const catalogue: CatalogueIdea[] = CATALOGUE.filter(entry => !hidden.has(entry.id)).map(
      ({ needs: _needs, ...entry }) => ({
        ...entry,
        liked: had(entry.id, 'more_like_this'),
        started: had(entry.id, 'started'),
      }),
    );
    const last = file.generations.at(-1);
    return {
      ...file.settings,
      ideas: structuredClone(file.ideas),
      catalogue,
      newCount: file.ideas.filter(idea => !file.seenAt || idea.createdAt > file.seenAt).length,
      manualLeft: Math.max(0, POLICY.manualPerDay - used),
      manualPerDay: POLICY.manualPerDay,
      generating: this.#generating,
      ...(last ? { lastGeneratedAt: last.at } : {}),
      ...(this.#note ? { note: this.#note } : {}),
    };
  }

  configure(settings: { [K in keyof IdeaSettings]?: IdeaSettings[K] | undefined }): IdeasState {
    const next = IdeaSettingsSchema.safeParse({ ...this.#file.settings, ...settings });
    if (!next.success) throw new IdeaError('Ideas per batch is 1 to 8.');
    this.#file.settings = next.data;
    this.#save();
    return this.view();
  }

  /** The nightly batch; it never throws (a skip is logged). */
  async nightly(signal?: AbortSignal): Promise<void> {
    try {
      await this.#generate('nightly', signal);
    } catch (error) {
      this.#d.log(`[ideas] nightly batch skipped: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** A refresh from the page; a refusal or a failure throws IdeaError with the reason. */
  async refresh(): Promise<IdeasState> {
    await this.#generate('manual');
    return this.view();
  }

  async #generate(trigger: 'nightly' | 'manual', signal?: AbortSignal): Promise<void> {
    const at = new Date(this.#now());
    const day = this.#day();
    const { settings, generations } = this.#file;
    if (this.#generating) throw new IdeaError('Ideas are already being made; wait a moment.');
    if (!settings.enabled) throw new IdeaError('Ideas are turned off.');
    if (!this.#d.hasModel()) throw new IdeaError('No model is set up.');
    if (trigger === 'nightly' && settings.auto === 'off') throw new IdeaError('the daily batch is off');
    if (trigger === 'nightly' && generations.some(entry => entry.trigger === 'nightly' && entry.day === day))
      throw new IdeaError('already made today');
    if (
      trigger === 'manual' &&
      generations.filter(entry => entry.trigger === 'manual' && entry.day === day).length >= POLICY.manualPerDay
    )
      throw new IdeaError(`No refreshes left today (${POLICY.manualPerDay} a day).`);
    const sources = this.#d.sources(day);
    if (emptySources(sources)) throw new IdeaError('Not enough to go on yet. Chat a little more and try again.');
    const signature = `${sources.signature}:${this.#file.feedback.length}`;
    if (trigger === 'nightly' && generations.at(-1)?.signature === signature) throw new IdeaError('nothing new');
    const since = new Date(at.getTime() - POLICY.recentDays * 86_400_000).toISOString();
    const current = this.#file.ideas.map(idea => idea.title);
    const recent = this.#file.history
      .filter(entry => entry.at >= since && !current.includes(entry.title))
      .map(entry => entry.title)
      .slice(-POLICY.recentTitles)
      .reverse();
    this.#generating = true;
    this.#changed();
    const answer = await this.#d.objects
      .object({
        role: 'background',
        system: IDEAS_PROMPT,
        prompt: batchPrompt(sources, { count: settings.count, current, recent, feedback: this.#feedback() }),
        schema: IdeasAnswerSchema,
        signal,
      })
      .finally(() => {
        this.#generating = false;
      });
    if (signal?.aborted) {
      this.#changed();
      return;
    }
    const record = (count: number) =>
      (this.#file.generations = [...generations, { at: at.toISOString(), day, trigger, count, signature }].slice(
        -MAX.generations,
      ));
    if ('failed' in answer) {
      record(0);
      this.#note = 'The last batch of ideas failed.';
      this.#save();
      throw new IdeaError('Could not make new ideas. Try again later.');
    }
    const { ideas, dropped } = checkIdeas(answer.value.ideas, {
      sources,
      count: settings.count,
      now: at.toISOString(),
      avoid: [...current, ...recent],
      rejected: this.#file.rejected.map(entry => entry.title),
    });
    if (dropped.length) this.#d.log(`[ideas] dropped ${dropped.length}: ${dropped.join(', ')}`);
    record(ideas.length);
    if (ideas.length) {
      // Liked ideas stay (the newest few, after the new batch); the rest are replaced.
      const kept = this.#file.ideas.filter(idea => idea.state === 'liked').slice(-POLICY.keepLiked);
      this.#file.ideas = [...ideas, ...kept];
      this.#file.history = [
        ...this.#file.history,
        ...ideas.map(idea => ({ title: idea.title, at: idea.createdAt })),
      ].slice(-MAX.history);
    }
    this.#note = ideas.length ? undefined : 'No new ideas this time.';
    this.#save();
    this.#d.log(`[ideas] ${trigger} batch: ${ideas.length} ideas`);
    if (!ideas.length && trigger === 'manual') throw new IdeaError('No new ideas this time. Try again later.');
  }

  /** More like this keeps the idea; not interested hides it and it is never suggested again. */
  feedback(target: Target, kind: 'more_like_this' | 'not_interested'): IdeasState {
    const found = this.#target(target);
    const ref = found.idea ? { ideaId: found.idea.id } : { catalogId: found.catalogId as string };
    const id = found.idea?.id ?? found.catalogId;
    const at = new Date(this.#now()).toISOString();
    if (!this.#file.feedback.some(entry => entry.kind === kind && (entry.ideaId ?? entry.catalogId) === id))
      this.#file.feedback = [
        ...this.#file.feedback,
        { at, kind, ...ref, title: found.title, category: found.category },
      ].slice(-MAX.feedback);
    if (kind === 'more_like_this' && found.idea?.state === 'new') found.idea.state = 'liked';
    if (kind === 'not_interested') {
      if (!this.#file.rejected.some(entry => (entry.ideaId ?? entry.catalogId) === id))
        this.#file.rejected = [...this.#file.rejected, { title: found.title, at, ...ref }].slice(-MAX.rejected);
      this.#file.ideas = this.#file.ideas.filter(idea => idea.id !== found.idea?.id);
    }
    this.#save();
    return this.view();
  }

  /** Started: recorded, and its prompt goes back for the main chat's composer. */
  start(target: Target): { prompt: string; title: string } {
    const found = this.#target(target);
    const ref = found.idea ? { ideaId: found.idea.id } : { catalogId: found.catalogId as string };
    this.#file.feedback = [
      ...this.#file.feedback,
      {
        at: new Date(this.#now()).toISOString(),
        kind: 'started' as const,
        ...ref,
        title: found.title,
        category: found.category,
      },
    ].slice(-MAX.feedback);
    if (found.idea) found.idea.state = 'accepted';
    this.#save();
    return { prompt: found.prompt, title: found.title };
  }

  /** The page showed the ideas: they stop counting as new. */
  seen(): IdeasState {
    const { ideas, seenAt } = this.#file;
    if (ideas.some(idea => !seenAt || idea.createdAt > seenAt)) {
      this.#file.seenAt = new Date(this.#now()).toISOString();
      this.#save();
    }
    return this.view();
  }

  /** What the next batch leans towards and away from; newest first, bounded. */
  #feedback(): FeedbackSummary {
    const seen = new Set<string>();
    const liked = [...this.#file.feedback]
      .reverse()
      .filter(entry => entry.kind !== 'not_interested')
      .filter(entry => {
        const id = entry.ideaId ?? entry.catalogId ?? entry.title;
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      });
    return {
      liked: liked.slice(0, POLICY.likedInPrompt).map(entry => ({
        title: entry.title,
        category: entry.category,
        how: entry.kind === 'started' ? 'started' : 'more like this',
      })),
      rejected: [...this.#file.rejected]
        .reverse()
        .slice(0, POLICY.rejectedInPrompt)
        .map(entry => entry.title),
    };
  }

  #target(target: Target) {
    if (target.ideaId) {
      const idea = this.#file.ideas.find(each => each.id === target.ideaId);
      if (!idea) throw new IdeaError('This idea is gone; the page shows the current ones.');
      return { idea, title: idea.title, category: idea.category, prompt: idea.prompt };
    }
    const entry = target.catalogId ? catalogueEntry(target.catalogId) : undefined;
    if (!entry) throw new IdeaError('No such idea.');
    return { catalogId: entry.id, title: entry.title, category: entry.category, prompt: entry.prompt };
  }

  #now() {
    return this.#d.now?.() ?? Date.now();
  }

  #day() {
    return maintenanceDay(new Date(this.#now()), this.#d.zone?.());
  }

  #load(): IdeasFile {
    const { file, log } = this.#d;
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') log('[ideas] ideas.json could not be read');
      return empty();
    }
    try {
      const value = JSON.parse(text) as Partial<IdeasFile>;
      if (!Array.isArray(value.ideas)) throw new Error('no ideas');
      // Entries are the host's own; a hand edit that breaks one drops only that one.
      const list = <T>(items: T[] | undefined, ok: (item: Partial<T>) => boolean): T[] =>
        Array.isArray(items) ? items.filter(item => item && typeof item === 'object' && ok(item)) : [];
      const settings = IdeaSettingsSchema.safeParse(value.settings);
      return {
        version: 1,
        settings: settings.success ? settings.data : { ...IDEA_DEFAULTS },
        ideas: list(value.ideas, idea => IdeaCardSchema.safeParse(idea).success),
        history: list(value.history, entry => typeof entry.at === 'string'),
        feedback: list(value.feedback, entry => typeof entry.at === 'string'),
        rejected: list(value.rejected, entry => typeof entry.title === 'string'),
        generations: list(value.generations, entry => typeof entry.day === 'string'),
        ...(typeof value.seenAt === 'string' ? { seenAt: value.seenAt } : {}),
      };
    } catch {
      const aside = `${file}.unreadable-${Date.now()}`;
      try {
        copyFileSync(file, aside);
      } catch {
        // Start empty all the same.
      }
      log(`[ideas] ideas.json did not read; set aside as ${aside}`);
      return empty();
    }
  }

  #save() {
    const { file } = this.#d;
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const temporary = `${file}.${process.pid}.tmp`;
      try {
        writeFileSync(temporary, `${JSON.stringify(this.#file, null, 2)}\n`, { mode: 0o600 });
        renameSync(temporary, file);
      } catch (error) {
        rmSync(temporary, { force: true });
        throw error;
      }
      try {
        chmodSync(file, 0o600);
      } catch {
        // NTFS uses the profile ACL.
      }
    } catch {
      this.#d.log('[ideas] ideas.json could not be written');
    }
    this.#changed();
  }

  #changed() {
    try {
      this.#d.changed();
    } catch {
      // A listener never fails a batch.
    }
  }
}
