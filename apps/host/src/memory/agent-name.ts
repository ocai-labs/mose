// The agent's name: the `Name:` line (or 名字：) of memory/SOUL.md, else Mose. SOUL.md is the user's file, so the name
// changes only by the user's hand: their own edit in System Files, the name card on a new install
// (requests/first-run.ts), or self_set quoting their request (requests/self-set.ts). Those last two write only the
// name line, in memory's queue, as a user edit: one git commit.
import type { Memory } from './memory.ts';
import { containsSecrets } from './secrets.ts';
import { serialized } from './serial.ts';

export const DEFAULT_AGENT_NAME = 'Mose';
export const MAX_AGENT_NAME = 40;
/** The name line; the name is on that line only (never the next one). */
const nameLine = () => /^(?:Name|名字)[ \t]*[:：][ \t]*(.*?)[ \t]*$/imu;
/** Control and format characters (bidi overrides, zero-width) and line or paragraph separators: a name with one is
 * refused. */
const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/** The name SOUL.md gives, if any. */
export const soulName = (soul: string): string | undefined => nameLine().exec(soul)?.[1] || undefined;

/**
 * A name the user gave, trimmed: 1 to MAX_AGENT_NAME characters without control or format characters, and not one
 * memory's secret scrubber would redact ("Bearer"), else undefined.
 */
export function cleanAgentName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const name = value.trim();
  if (!name || [...name].length > MAX_AGENT_NAME || CONTROL.test(name)) return undefined;
  return containsSecrets(`Name: ${name}`) ? undefined : name;
}

/** SOUL.md with its name line set: replaced where it is, else added under the heading and its comment. */
export function soulWithName(soul: string, name: string): string {
  const line = `Name: ${name}`;
  if (nameLine().test(soul)) return soul.replace(nameLine(), () => line);
  const lines = soul.split('\n');
  let at = 0;
  if (lines[0]?.startsWith('# ')) {
    at = 1;
    while (at < lines.length && (lines[at]!.trim() === '' || lines[at]!.trim().startsWith('<!--'))) {
      // A comment may run over several lines: the name goes after its end.
      if (lines[at]!.trim().startsWith('<!--')) while (at < lines.length - 1 && !lines[at]!.includes('-->')) at++;
      at++;
    }
  }
  lines.splice(at, 0, line);
  return lines.join('\n');
}

/** The host note's key: a conversation's window keeps the prompt it started with (the old name), so the next turn
 * there hears the new one; only the newest such note waits. */
export const AGENT_NAME_NOTE = 'agent_name';
export const renamedNote = (name: string) =>
  `The user renamed you: your name is now ${name} (SOUL.md). Use it from now on.`;

/** Writes the name into SOUL.md as a user edit (search index, one commit); resolves whether it changed. */
export function nameAgent(memory: Memory, name: string): Promise<boolean> {
  return serialized(memory, async () => {
    const { store, search, git } = memory;
    const soul = store.read('SOUL.md');
    const next = soulWithName(soul, name);
    if (next === soul) return false;
    // Only the name line changed, and the name passed cleanAgentName: the rest goes back as it was, not scrubbed
    // again (a line of the user's that only looks like a secret, "never share my password with anyone", stays).
    store.writeWhole('SOUL.md', next, { scrub: false });
    search.updateFile('SOUL.md');
    if (store.regenerateIndexFiles()) search.updateFile('INDEX.md');
    git.commit(`User named the agent ${name}`);
    return true;
  });
}
