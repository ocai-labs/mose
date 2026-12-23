// System Files (the Library's last section): the memory folder as the user reads and edits it, each file with an
// "About this file" note that is not part of the file. The page is untrusted, so every rule is here: which
// paths it may reach (memory's own checks: no traversal, hidden files or links; and only a file memory lists, by its
// name on disk with its case, since Windows and macOS would open `Inbox.md` as inbox.md under another file's rules),
// which files are read-only, how large a write may be, that a write names the version it edited (a newer change by
// the agent is never overwritten blindly), and the checks a user edit passes (validateUserEdit). A write is one git
// commit, a user edit; a restore puts a file back as it was at a commit, as a new user edit under the same checks. A
// write while memory's queue is busy (remember, forget, consolidation wait on a model there) is refused at once.
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { FileAbout, FileWriter, HandEdits, SystemFileContent, SystemFileEntry } from '@mose/protocol';
import { HEARTBEAT_FILE } from '../review/heartbeat.ts';
import { PREFERENCES_FILE, parseProactivePreferences } from '../review/preferences.ts';
import { localDate } from '../shared/time.ts';
import type { Memory } from './memory.ts';
import { memoryBusy, serialized } from './serial.ts';
import { repairStructure, validateUserEdit } from './validate.ts';

/** A refusal the user should read (a rule, not a failure): the page shows its text. */
export class FileRefusal extends Error {}

export interface AboutFile {
  /** A path inside memory. `*` matches within one path segment, `**` any depth; the first match wins. */
  pattern: string;
  purpose: string;
  writers: FileWriter[];
  handEdits: HandEdits;
  /** The host refuses every write to it. */
  readOnly: boolean;
  /** What else to know: when it is loaded, what changes it, where to change it instead. */
  note?: string;
}

/** Every file the host knows, specific patterns first. */
export const ABOUT_FILES: readonly AboutFile[] = [
  {
    pattern: 'SOUL.md',
    purpose:
      'Persona and communication style: who the agent is, its name, how it speaks, and its principles. Loaded at the start of each conversation.',
    writers: ['user'],
    handEdits: 'kept',
    readOnly: false,
    note: 'This file belongs to you; the agent changes only its Name line, when you rename it.',
  },
  {
    pattern: 'USER.md',
    purpose:
      'Working notes about you: name, preferences, recent developments, and things to avoid. Loaded at the start of each conversation.',
    writers: ['user', 'agent'],
    handEdits: 'kept',
    readOnly: false,
    note: 'The agent updates this when you ask it to remember something or during nightly consolidation, building on your edits.',
  },
  {
    pattern: 'NOW.md',
    purpose:
      'Current tasks and commitments, including pending and completed items. Loaded at the start of each conversation.',
    writers: ['user', 'agent'],
    handEdits: 'kept',
    readOnly: false,
    note: 'The agent adds, checks off, or removes entries after conversations.',
  },
  {
    pattern: 'AGENTS.md',
    purpose:
      'Procedural memory: the agent’s own guide to conventions, website and tool quirks, and lessons learned. Loaded at the start of each conversation.',
    writers: ['agent', 'user'],
    handEdits: 'kept',
    readOnly: false,
  },
  {
    pattern: 'INDEX.md',
    purpose:
      'Memory index: one line per file, describing its contents and size. The agent uses it to choose files to read. Loaded at the start of each conversation.',
    writers: ['system'],
    handEdits: 'overwritten',
    readOnly: true,
    note: 'Its file list is regenerated whenever memory changes; read-only.',
  },
  {
    pattern: 'inbox.md',
    purpose:
      'Candidate memories from conversations are recorded here with their trust status, then accepted or discarded during nightly consolidation. Not included in conversation context.',
    writers: ['agent'],
    handEdits: 'overwritten',
    readOnly: true,
    note: 'The system parses each line and removes processed entries during consolidation, so this file is read-only. Ask the agent to forget an item in chat.',
  },
  {
    pattern: PREFERENCES_FILE,
    purpose:
      'Proactive contact preferences: Tell me about / Never tell me about / When / How. The agent reads this before proactively messaging you.',
    writers: ['user', 'agent'],
    handEdits: 'kept',
    readOnly: false,
    note: 'The When section must list readable time windows, one per line. The agent changes this file only when you ask in chat.',
  },
  {
    pattern: HEARTBEAT_FILE,
    purpose:
      'Heartbeat checklist: one item per line, checked during the morning review. The agent only notifies you when needed. This file contains the checklist, not results.',
    writers: ['user', 'agent'],
    handEdits: 'kept',
    readOnly: false,
    note: 'The agent changes this file only when you ask in chat.',
  },
  {
    pattern: 'dreams/SYNTHESIS.md',
    purpose:
      'A short summary of how to work well with you. The agent distills it each night from its daily reflections and reads it at the start of each conversation, so the lessons carry over.',
    writers: ['agent', 'user'],
    handEdits: 'kept',
    readOnly: false,
    note: 'Rewritten after each new reflection, building on your edits: remove a line you disagree with and it stays gone.',
  },
  {
    pattern: 'dreams/*.md',
    purpose:
      'The agent wrote this note to itself at the end of the day. It looks back on your conversations and works out what helped, what missed, and what to do differently next time. Treat it as one day’s impressions, which later days may revise. Not loaded into conversations.',
    writers: ['agent', 'user'],
    handEdits: 'kept',
    readOnly: false,
    note: 'The numbers at the top are counted by the host, not written by the model. You can edit it at any time.',
  },
  {
    pattern: 'journal/*.md',
    purpose: 'Daily notes: key points and verified facts recorded after conversations, one file per day.',
    writers: ['agent', 'user'],
    handEdits: 'kept',
    readOnly: false,
    note: 'The agent only appends; it does not rewrite existing content.',
  },
  {
    pattern: 'people/*.md',
    purpose:
      'A page for an important person. Frontmatter records display_name / summary / rank / updated; the body contains Facts and History.',
    writers: ['agent', 'user'],
    handEdits: 'kept',
    readOnly: false,
    note: 'Maintained during nightly consolidation. Your edits are kept, though they may be merged or reworded.',
  },
  {
    pattern: 'projects/*.md',
    purpose: 'Long-term projects: goals, progress, decisions, and next steps. Moved to archive/ when complete.',
    writers: ['agent', 'user'],
    handEdits: 'kept',
    readOnly: false,
  },
  {
    pattern: 'topics/*/PROFILE.md',
    purpose: 'Topic profile: preferences and knowledge about a subject such as food or travel.',
    writers: ['agent', 'user'],
    handEdits: 'kept',
    readOnly: false,
    note: 'Maintained during nightly consolidation; your edits are kept.',
  },
  {
    pattern: 'topics/**',
    purpose: 'Preferences and knowledge organized by topic.',
    writers: ['agent', 'user'],
    handEdits: 'kept',
    readOnly: false,
  },
  {
    pattern: 'archive/**',
    purpose:
      'Archive of completed projects and infrequently used content. Not included in conversation context; searched when needed.',
    writers: ['agent', 'user'],
    handEdits: 'kept',
    readOnly: false,
  },
];

const GENERIC: Omit<FileAbout, 'known'> = {
  purpose:
    'A file in the memory directory. The agent reads it as needed using INDEX.md and may update it during consolidation.',
  writers: ['agent', 'user'],
  handEdits: 'kept',
  readOnly: false,
};

const globs = new Map<string, RegExp>();
/** `*` within one path segment, `**` at any depth; everything else literally. Case is ignored: on Windows and macOS
 * `Inbox.md` on disk is the inbox, so a file whose name differs only in case keeps the known file's rules. */
export function globMatch(pattern: string, path: string): boolean {
  let regex = globs.get(pattern);
  if (!regex) {
    regex = new RegExp(
      `^${pattern
        .split(/(\*\*|\*)/u)
        .map(part => (part === '**' ? '.*' : part === '*' ? '[^/]*' : part.replace(/[.+?^${}()|[\]\\]/gu, '\\$&')))
        .join('')}$`,
      'iu',
    );
    globs.set(pattern, regex);
  }
  return regex.test(path);
}

/** The note the page shows above a file; known is false for the generic one. */
export function aboutFor(path: string): FileAbout {
  const entry = ABOUT_FILES.find(candidate => globMatch(candidate.pattern, path));
  if (!entry) return { ...GENERIC, known: false };
  const { pattern: _pattern, ...about } = entry;
  return { ...about, known: true };
}

/** A write longer than this is refused. */
export const MAX_WRITE_CHARS = 100_000;
/** A file longer than this is shown cut off, and cannot be edited here. */
export const MAX_READ_CHARS = 1_000_000;
/** How many versions a file's history lists. */
export const HISTORY_LIMIT = 30;
const MAX_PATH = 512;

/** The refusals, as fixed sentences the page can translate. */
export const REFUSALS = {
  invalidPath: 'This is not a file in memory.',
  notFound: 'This file does not exist.',
  readOnly: 'This file is read-only.',
  tooLong: `A file is limited to ${MAX_WRITE_CHARS} characters.`,
  tooLarge: 'This file is too large to edit here.',
  stale: 'This file has changed. Reopen it before editing.',
  busy: 'Memory is being updated; try again in a moment.',
  noHistory: 'Version history is not available.',
  noVersion: 'This file does not exist in that version.',
} as const;

const versionOf = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);

export interface SystemFilesDeps {
  memory: Memory;
  /** A file was written (SOUL.md may have renamed the agent): the host tells the pages what changed. */
  changed?(path: string): void;
  now?(): Date;
}

export class SystemFiles {
  readonly #d: SystemFilesDeps;

  constructor(deps: SystemFilesDeps) {
    this.#d = deps;
  }

  /** Every folder (empty ones too) and every Markdown file in memory; hidden entries and links are left out. */
  list(): { folders: string[]; files: SystemFileEntry[] } {
    const { store } = this.#d.memory;
    const folders: string[] = [];
    const walk = (folder: string, prefix: string) => {
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        if (entry.name.startsWith('.') || !entry.isDirectory()) continue;
        const path = prefix ? `${prefix}/${entry.name}` : entry.name;
        folders.push(path);
        walk(join(folder, entry.name), path);
      }
    };
    walk(store.directory, '');
    const files: SystemFileEntry[] = [];
    for (const path of store.list()) {
      const entry = this.#entry(path);
      if (entry) files.push(entry);
    }
    return { folders: folders.sort(), files };
  }

  async read(path: string): Promise<SystemFileContent> {
    this.#check(path);
    const entry = this.#entry(path);
    if (!entry) throw new FileRefusal(REFUSALS.notFound);
    const full = this.#d.memory.store.read(path);
    return {
      ...entry,
      content: full.slice(0, MAX_READ_CHARS),
      truncated: full.length > MAX_READ_CHARS,
      version: versionOf(full),
      about: aboutFor(path),
      history: await this.#d.memory.git.history(path, HISTORY_LIMIT),
    };
  }

  /** The user's edit of a file they opened at `version`. */
  write(path: string, content: string, version: string): Promise<SystemFileContent> {
    return this.#save(path, content, version, `User edit: ${path}`);
  }

  /** Puts the file back as it was at commit `hash`, as a new user edit. */
  async restore(path: string, hash: string, version: string): Promise<SystemFileContent> {
    this.#check(path);
    if (aboutFor(path).readOnly) throw new FileRefusal(REFUSALS.readOnly);
    if (!this.#entry(path)) throw new FileRefusal(REFUSALS.notFound);
    if (!(await this.#d.memory.git.history(path, 1)).length) throw new FileRefusal(REFUSALS.noHistory);
    const content = await this.#d.memory.git.fileAt(hash, path);
    if (content === undefined) throw new FileRefusal(REFUSALS.noVersion);
    return this.#save(path, content, version, `User restored ${path} to ${hash.slice(0, 7)}`);
  }

  async #save(path: string, content: string, version: string, message: string): Promise<SystemFileContent> {
    this.#check(path);
    if (aboutFor(path).readOnly) throw new FileRefusal(REFUSALS.readOnly);
    if (content.length > MAX_WRITE_CHARS) throw new FileRefusal(REFUSALS.tooLong);
    const { memory } = this.#d;
    // Remember, forget and consolidation hold the queue across model calls: waiting there would outlast the page's
    // request, and the write would land after it gave up. Refused at once instead; the page keeps the draft.
    if (memoryBusy(memory)) throw new FileRefusal(REFUSALS.busy);
    // The check and the write run in memory's queue, so no consolidation or checkpoint writes in between.
    const saved = await serialized(memory, async () => {
      const { store, search, git } = memory;
      if (!this.#entry(path)) throw new FileRefusal(REFUSALS.notFound);
      const before = store.read(path);
      if (before.length > MAX_READ_CHARS) throw new FileRefusal(REFUSALS.tooLarge);
      if (version !== versionOf(before)) throw new FileRefusal(REFUSALS.stale);
      const next = repairStructure(path, content, localDate(this.#d.now?.() ?? new Date()));
      if (next === before) return false;
      const problems = [...validateUserEdit(path, before, next).problems, ...formatProblems(path, next)];
      if (problems.length) throw new FileRefusal(problems.join('; '));
      store.writeWhole(path, next);
      search.updateFile(path);
      if (store.regenerateIndexFiles()) search.updateFile('INDEX.md');
      git.commit(message);
      return true;
    });
    if (saved) this.#d.changed?.(path);
    return this.read(path);
  }

  /** A path inside memory that the store accepts (memory's own checks: no traversal, hidden files or links). */
  #check(path: string): void {
    if (!path || path.length > MAX_PATH) throw new FileRefusal(REFUSALS.invalidPath);
    try {
      this.#d.memory.store.resolvePath(path);
    } catch {
      throw new FileRefusal(REFUSALS.invalidPath);
    }
  }

  /** A file memory lists under exactly this path. The file system may ignore case and find `Inbox.md` as inbox.md;
   * every rule here goes by the path, so any other spelling is no file. */
  #entry(path: string): SystemFileEntry | undefined {
    if (!this.#d.memory.store.list().includes(path)) return undefined;
    try {
      const stat = lstatSync(this.#d.memory.store.resolvePath(path));
      if (!stat.isFile()) return undefined;
      return {
        path,
        format: 'markdown',
        size: stat.size,
        modifiedAt: stat.mtime.toISOString(),
        readOnly: aboutFor(path).readOnly,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }
}

/** The formats the host reads back besides the memory pages: the proactive preferences need a readable When. */
function formatProblems(path: string, content: string): string[] {
  if (path !== PREFERENCES_FILE) return [];
  const { problems } = parseProactivePreferences(content);
  return problems.length ? [`${PREFERENCES_FILE} needs a ## When section with readable time windows`] : [];
}
