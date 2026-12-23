// Memory is a tree of Markdown files under <state>/memory. SOUL, USER, NOW, AGENTS and INDEX are
// resident (in every prompt, within a token budget); the rest is read on demand. Notes go to inbox.md only, each
// line tagged trusted or untrusted and with its source (`[src:<conversation>/<turn>/<item>]`, each part URI-encoded;
// older lines without the conversation, `[src:<turn>/<item>]`, belong to the main chat); secrets are scrubbed on every
// write. INDEX.md keeps its template; nightly consolidation regenerates its "## Files" section from the tree.
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { MAIN } from '@mose/protocol';
import { HEARTBEAT_FILE, HEARTBEAT_TEMPLATE } from '../review/heartbeat.ts';
import { PREFERENCES_FILE, PROACTIVE_TEMPLATE } from '../review/preferences.ts';
import { estimateTokens, truncateToTokens } from '../shared/tokens.ts';
import { DEFAULT_AGENT_NAME, soulName } from './agent-name.ts';
import { scrubSecrets } from './secrets.ts';

export const RESIDENT = ['SOUL.md', 'USER.md', 'NOW.md', 'AGENTS.md', 'INDEX.md'] as const;

export function budgetFor(path: string): number {
  if (/^(SOUL|USER)\.md$/.test(path)) return 1500;
  if (/^(NOW|INDEX)\.md$/.test(path)) return 1000;
  if (path === 'AGENTS.md' || path === 'dreams/SYNTHESIS.md') return 1200;
  if (path.startsWith('people/')) return 400;
  if (path.startsWith('projects/')) return 800;
  if (path.startsWith('topics/')) return 600;
  if (path === 'inbox.md') return 4000;
  if (path.startsWith('journal/')) return 6000;
  return 1500;
}

const TEMPLATES: Record<string, string> = {
  'SOUL.md':
    '# SOUL\n\n<!-- This file belongs to the user; only the user edits it. -->\nName: Mose\n\nYou are the user’s personal assistant for everyday tasks. Be concise, warm and honest, in the user’s language; respect their preferences and say when you are unsure.\n',
  'USER.md': '# USER\n',
  'NOW.md': '# NOW\n',
  'AGENTS.md': '# AGENTS\n\n<!-- Working methods, site quirks and lessons (not facts about the user). -->\n',
  'INDEX.md':
    '# Memory index\n\n- SOUL.md: persona and name\n- USER.md: the user’s profile and preferences\n- NOW.md: current work and commitments\n- AGENTS.md: methods and lessons\n- people/, projects/, topics/: read when relevant\n- journal/: daily records\n- inbox.md: candidate notes, not resident\n\n## Files\n',
  'inbox.md': '# Inbox\n',
  // The user's files for the morning review (review/): changed by the user or preferences_update.
  [PREFERENCES_FILE]: PROACTIVE_TEMPLATE,
  [HEARTBEAT_FILE]: HEARTBEAT_TEMPLATE,
};

/** A file's one-line description: a person's display name and summary, else its first heading or description line. */
function describe(text: string): string {
  const name = /^display_name\s*:\s*(.+?)\s*$/mu.exec(text)?.[1];
  const summary = /^summary\s*:\s*(.+?)\s*$/mu.exec(text)?.[1];
  if (name) return summary ? `${name}: ${summary}` : name;
  const line = text.split(/\r?\n/u).find(line => /^(?:#{1,6}\s|description\s*:)/iu.test(line));
  return (line ?? '').replace(/^(?:#{1,6}\s+|description\s*:\s*)/iu, '').trim();
}

/** Rename errors that are passing on Windows: another process (a git commit reading the file, a virus scanner) has the
 * target open for a moment. */
const BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']);
/** Waits between rename tries, in ms (about 60 ms in all). */
const RENAME_WAITS = [1, 2, 4, 6, 8, 8, 10, 10, 10];
const sleeper = new Int32Array(new SharedArrayBuffer(4));

/** Renames `temporary` over `target`, trying again while the target is busy; on failure the temporary file is removed
 * and the error thrown. */
export function replaceFile(temporary: string, target: string, waits: readonly number[] = RENAME_WAITS): void {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(temporary, target);
      return;
    } catch (error) {
      const wait = waits[attempt];
      if (wait === undefined || !BUSY.has((error as NodeJS.ErrnoException).code ?? '')) {
        rmSync(temporary, { force: true });
        throw error;
      }
      Atomics.wait(sleeper, 0, 0, wait);
    }
  }
}

export interface InboxEntry {
  at: string;
  trust: 'trusted' | 'untrusted';
  /** The conversation the note came from (MAIN or a topic id). */
  conversationId: string;
  turnId: string;
  itemId: string;
  text: string;
  raw: string;
}

export class MemoryStore {
  readonly directory: string;

  constructor(directory: string) {
    this.directory = directory;
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    for (const folder of ['people', 'projects', 'topics', 'journal'])
      mkdirSync(join(directory, folder), { recursive: true });
    for (const [name, text] of Object.entries(TEMPLATES)) {
      try {
        writeFileSync(join(directory, name), text, { flag: 'wx', mode: 0o600 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
  }

  /** A relative .md path inside memory: no dot segments, hidden files, drive letters or device names. */
  resolvePath(path: string): string {
    if (
      typeof path !== 'string' ||
      !path ||
      isAbsolute(path) ||
      path.includes('\\') ||
      !path.endsWith('.md') ||
      path.split('/').some(
        part =>
          !part ||
          part.startsWith('.') ||
          /[. ]$/u.test(part) ||
          // biome-ignore lint/suspicious/noControlCharactersInRegex: rejects ':' and C0 controls (invalid on Windows)
          /[:\x00-\x1f]/u.test(part) ||
          /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part),
      )
    )
      throw new Error(`Invalid memory path: ${String(path).slice(0, 200)}`);
    const full = join(this.directory, path);
    // Never follow a link out of the memory directory.
    let at = this.directory;
    for (const part of path.split('/')) {
      at = join(at, part);
      try {
        if (lstatSync(at).isSymbolicLink()) throw new Error(`Invalid memory path: ${path}`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
        throw error;
      }
    }
    return full;
  }

  read(path: string): string {
    try {
      return readFileSync(this.resolvePath(path), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
      throw error;
    }
  }

  /** A file cut to its budget, and whether it was cut. */
  readBudgeted(path: string): { text: string; truncated: boolean } {
    return truncateToTokens(this.read(path), budgetFor(path));
  }

  /** Writes the file whole, its secrets scrubbed unless `scrub` is false (a caller that changed one checked line). */
  writeWhole(path: string, content: string, { scrub = true }: { scrub?: boolean } = {}): void {
    const full = this.resolvePath(path);
    mkdirSync(dirname(full), { recursive: true });
    const temporary = `${full}.${process.pid}.tmp`;
    writeFileSync(temporary, scrub ? scrubSecrets(content) : content, { mode: 0o600 });
    replaceFile(temporary, full);
  }

  list(): string[] {
    const result: string[] = [];
    const walk = (dir: string, prefix: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith('.')) continue;
        const path = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) walk(join(dir, entry.name), path);
        else if (entry.isFile() && entry.name.endsWith('.md')) result.push(path);
      }
    };
    walk(this.directory, '');
    return result.sort();
  }

  appendInbox(entry: Omit<InboxEntry, 'raw'>): void {
    const text = scrubSecrets(entry.text).replace(/\s+/gu, ' ').trim();
    if (!text) return;
    const source = [entry.conversationId, entry.turnId, entry.itemId].map(encodeURIComponent).join('/');
    const line = `- [${new Date(entry.at).toISOString()}] [${entry.trust}] [src:${source}] ${text}`;
    this.writeWhole('inbox.md', `${this.read('inbox.md').trimEnd()}\n${line}\n`);
  }

  readInbox(): InboxEntry[] {
    return this.read('inbox.md')
      .split(/\r?\n/u)
      .flatMap(raw => {
        const match = /^- \[([^\]]+)\] \[(trusted|untrusted)\] \[src:([^\]]*)\] (.*)$/u.exec(raw);
        if (!match) return [];
        const parts = match[3]!.split('/');
        // The older form has no conversation: the main chat.
        if (parts.length === 2) parts.unshift(MAIN);
        if (parts.length !== 3) return [];
        const [conversationId, turnId, itemId] = parts;
        try {
          return [
            {
              at: match[1]!,
              trust: match[2] as InboxEntry['trust'],
              conversationId: decodeURIComponent(conversationId!),
              turnId: decodeURIComponent(turnId!),
              itemId: decodeURIComponent(itemId!),
              text: match[4]!,
              raw,
            },
          ];
        } catch {
          return [];
        }
      });
  }

  /** Removes these inbox lines (by their exact text, each once), keeping every other line: notes added meanwhile stay. */
  clearInbox(entries: readonly InboxEntry[]): void {
    const counts = new Map<string, number>();
    for (const entry of entries) counts.set(entry.raw, (counts.get(entry.raw) ?? 0) + 1);
    const remaining = this.read('inbox.md')
      .split(/\r?\n/u)
      .filter(line => {
        const count = counts.get(line) ?? 0;
        if (!count) return true;
        counts.set(line, count - 1);
        return false;
      });
    this.writeWhole('inbox.md', `${remaining.join('\n').trimEnd()}\n`);
  }

  /** A completed project moves whole to archive/; returns the new path. */
  moveToArchive(path: string, content: string): string {
    if (!/^projects\/[^/]+\.md$/u.test(path)) throw new Error('Only a completed project can be moved to archive');
    const destination = `archive/${path}`;
    if (this.read(destination)) throw new Error(`Archive already exists: ${destination}`);
    this.writeWhole(destination, content);
    rmSync(this.resolvePath(path));
    return destination;
  }

  /**
   * Rewrites INDEX.md's "## Files" section from the tree: one line per file with its description and size, the
   * journal and the dated dreams as one line each. The rest of INDEX.md stays as it is. Descriptions shorten, and then the last files give way to
   * a count, so the index stays within its budget. Returns whether INDEX.md changed.
   */
  regenerateIndexFiles(): boolean {
    const before = this.read('INDEX.md') || TEMPLATES['INDEX.md']!;
    const paths = this.list().filter(path => path !== 'INDEX.md');
    const daily = (folder: string) => (path: string) =>
      new RegExp(`^${folder}/\\d{4}-\\d{2}-\\d{2}\\.md$`, 'u').test(path);
    const folders = [
      { folder: 'journal', kind: 'daily files' },
      { folder: 'dreams', kind: 'nightly reflections' },
    ].map(entry => ({ ...entry, paths: paths.filter(daily(entry.folder)) }));
    const grouped = new Set(folders.flatMap(entry => entry.paths));
    const files = paths
      .filter(path => !grouped.has(path))
      .map(path => {
        const text = this.read(path);
        return { path, description: describe(text), tokens: estimateTokens(text) };
      });
    for (const { folder, kind, paths: dated } of folders) {
      const latest = dated.at(-1);
      if (latest)
        files.push({
          path: `${folder}/`,
          description: `${dated.length} ${kind}, latest ${latest.slice(folder.length + 1, -3)}`,
          tokens: estimateTokens(this.read(latest)),
        });
    }
    const at = /^## Files[ \t]*$/mu.exec(before);
    const head = at ? before.slice(0, at.index) : `${before.trimEnd()}\n\n`;
    const afterHeading = at ? before.slice(at.index + at[0].length) : '';
    const next = /^## /mu.exec(afterHeading);
    const tail = next ? `\n${afterHeading.slice(next.index)}` : '';
    const render = (shown: typeof files, length: number) => {
      const lines = shown.map(
        file =>
          `- ${file.path}${length && file.description ? ` — ${file.description.slice(0, length)}` : ''} (${file.tokens} tokens)`,
      );
      if (shown.length < files.length)
        lines.push(`- … and ${files.length - shown.length} more (memory_search finds them)`);
      return `${head}## Files\n\n${lines.join('\n')}\n${tail}`;
    };
    let index = render(files, 60);
    for (const length of [30, 15, 0]) if (estimateTokens(index) > budgetFor('INDEX.md')) index = render(files, length);
    for (let shown = files.length - 1; shown >= 0 && estimateTokens(index) > budgetFor('INDEX.md'); shown--)
      index = render(files.slice(0, shown), 0);
    if (index === before) return false;
    this.writeWhole('INDEX.md', index);
    return true;
  }

  /** The agent's name: SOUL.md's `Name:` line (or 名字：), else Mose (agent-name.ts). */
  agentName(): string {
    return soulName(this.read('SOUL.md'))?.slice(0, 64) || DEFAULT_AGENT_NAME;
  }
}
