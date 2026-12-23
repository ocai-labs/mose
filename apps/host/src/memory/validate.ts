// What the host checks in every model rewrite of a memory file before it is written (the rules live here,
// the prompts only describe them): the file's token budget, 📌 lines kept, no secrets, at most a third of the lines
// deleted, every open NOW item kept (or ticked, or marked as moved), the fixed formats of people pages and domain
// profiles, and NOW rows that are open, dated items rather than standing rules.
import { estimateTokens } from '../shared/tokens.ts';
import { containsSecrets } from './secrets.ts';
import { isStandingRule } from './standing-rule.ts';
import { budgetFor } from './store.ts';

// ---- Fixed formats: people pages and domain profiles ----

/** people/<slug>.md has a fixed format. */
export const isPersonPage = (path: string) => /^people\/[^/]+\.md$/u.test(path);
/** topics/<domain>/PROFILE.md has a fixed format. */
export const isProfilePage = (path: string) => /^topics\/[a-z][a-z0-9-]*\/PROFILE\.md$/u.test(path);
export const PERSON_NOTE =
  '<!-- This is the assistant’s understanding of this person and may be outdated; defer to the user’s latest account. -->';
export const PROFILE_NOTE =
  '<!-- This is the assistant’s understanding of the user’s preferences in this domain and may be outdated; defer to the user’s latest account. -->';

const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/u;

/** Minimal `key: value` YAML frontmatter (no nesting); undefined when the file does not start with one. */
export function parseFrontmatter(text: string): { fields: Record<string, string>; body: string } | undefined {
  const match = FRONTMATTER.exec(text);
  if (!match) return undefined;
  const fields: Record<string, string> = {};
  for (const line of match[1]!.split(/\r?\n/u)) {
    const field = /^([A-Za-z_][\w-]*)\s*:\s*(.*?)\s*$/u.exec(line);
    if (field) fields[field[1]!] = field[2]!.replace(/^(["'])(.*)\1$/u, '$2');
  }
  return { fields, body: text.slice(match[0].length) };
}

/** The `## ` sections of a body and their lines. */
function sections(body: string): Map<string, string[]> {
  const result = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const line of body.split(/\r?\n/u)) {
    const heading = /^##\s+(.+?)\s*$/u.exec(line);
    if (heading) {
      current = [];
      result.set(heading[1]!, current);
    } else if (/^#\s/u.test(line)) current = undefined;
    else current?.push(line);
  }
  return result;
}

/** Problems with a people page or a domain profile; other paths have no fixed format. */
export function validateStructure(path: string, content: string): string[] {
  if (!isPersonPage(path) && !isProfilePage(path)) return [];
  const front = parseFrontmatter(content);
  if (!front) return ['Missing YAML frontmatter (the file must begin with ---)'];
  const f = front.fields;
  const parts = sections(front.body);
  return [
    ...(!f.updated || !DATE.test(f.updated) ? ['Frontmatter missing updated (YYYY-MM-DD)'] : []),
    ...(isPersonPage(path) ? personProblems(f, parts) : profileProblems(f, parts)),
  ];
}

function personProblems(f: Record<string, string>, parts: Map<string, string[]>): string[] {
  const problems: string[] = [];
  if (!f.display_name?.trim()) problems.push('Frontmatter missing display_name');
  if (f.summary === undefined) problems.push('Frontmatter missing summary');
  if (!/^[1-9]\d*$/u.test(f.rank ?? '')) problems.push('Frontmatter rank must be a positive integer (1 = closest)');
  for (const name of ['Facts', 'History']) if (!parts.has(name)) problems.push(`Missing ## ${name} section`);
  for (const line of parts.get('History') ?? [])
    if (line.trim() && !/^\s*<!--.*-->\s*$/u.test(line) && !/^[-*+]\s+(?:~~)?\d{4}-\d{2}-\d{2}\b/u.test(line))
      problems.push(`Each History entry must start with a date: ${line.trim().slice(0, 40)}`);
  return problems;
}

function profileProblems(f: Record<string, string>, parts: Map<string, string[]>): string[] {
  const problems: string[] = [];
  if (!/^\d+$/u.test(f.entries ?? '')) problems.push('Frontmatter missing entries count');
  if (!parts.size) problems.push('At least one ## section is required');
  return problems;
}

/** The host-kept parts of a fixed-format page: `updated`, `entries` and the "may be outdated" note. */
export function repairStructure(path: string, content: string, today: string): string {
  if (!isPersonPage(path) && !isProfilePage(path)) return content;
  const front = parseFrontmatter(content);
  if (!front) return content;
  const note = isPersonPage(path) ? PERSON_NOTE : PROFILE_NOTE;
  const header = FRONTMATTER.exec(content)![1]!.split(/\r?\n/u);
  const set = (key: string, value: string) => {
    const index = header.findIndex(line => new RegExp(`^${key}\\s*:`, 'u').test(line));
    if (index >= 0) header[index] = `${key}: ${value}`;
    else header.push(`${key}: ${value}`);
  };
  set('updated', today);
  if (isProfilePage(path))
    set('entries', String([...sections(front.body).values()].flat().filter(line => /^[-*+]\s+\S/u.test(line)).length));
  const body = front.body.includes(note) ? front.body : `${note}\n${front.body.replace(/^\s*\n/u, '')}`;
  return `---\n${header.join('\n')}\n---\n${body}`;
}

// ---- Whole-file rewrites ----

/** A NOW row marked as moved ("→ moved to projects/x.md"), and that mark with the rest of the row. */
export const MOVED_ROW = /(?:→|->)\s*moved\s+to\s*\S/iu;
const MOVED_TAIL = /\s*(?:→|->)\s*moved\s+to.*/iu;
const TICKED = /^[-*+]\s+\[[xX]\]/u;

const normalize = (line: string) => line.trim().replace(/\s+/gu, ' ');
/** Secrets are looked for line by line, as the store scrubs them (scrubSecrets): over the whole text "password" at the
 * end of one line would take the next line's first word as its value. */
const hasSecretLine = (text: string) => text.split(/\r?\n/u).some(containsSecrets);
const nonEmptyLines = (text: string) => text.split(/\r?\n/u).map(normalize).filter(Boolean);
/** A NOW row without its bullet, checkbox and "moved" mark: the same item ticked or moved has the same key. */
const loopKey = (line: string) => normalize(line.replace(/^[-*+]\s+(?:\[[ xX]\]\s*)?/u, '').replace(MOVED_TAIL, ''));

export interface RewriteValidation {
  ok: boolean;
  problems: string[];
}

/** How many old lines the rewrite deleted, counted as a multiset (duplicates cannot hide a deletion). A ticked box
 * keeps its row, and a host-kept frontmatter field (updated, entries) that changed is not a deletion. */
function deletedLines(path: string, old: string[], next: string[]): number {
  const counts = new Map<string, number>();
  for (const line of next) counts.set(line, (counts.get(line) ?? 0) + 1);
  const ticked = new Set(next.filter(line => TICKED.test(line)).map(loopKey));
  const hostField = (line: string) =>
    (isPersonPage(path) || isProfilePage(path)) && /^(?:updated|entries)\s*:/u.test(line);
  let deleted = 0;
  for (const line of old) {
    const n = counts.get(line) ?? 0;
    if (n) counts.set(line, n - 1);
    else if (!ticked.has(loopKey(line)) && !hostField(line)) deleted++;
  }
  return deleted;
}

/** Open NOW items of `old` that `next` neither keeps, ticks nor marks as moved; `resolved` rows were removed on
 * purpose. */
function missingNowItems(old: string[], next: string[], resolved: ReadonlySet<string>): string[] {
  return old
    .filter(line => /^[-*+]\s+/u.test(line) && !TICKED.test(line) && !MOVED_ROW.test(line) && !resolved.has(line))
    .filter(line => {
      const key = loopKey(line);
      return !next.some(
        candidate =>
          candidate === line || ((TICKED.test(candidate) || MOVED_ROW.test(candidate)) && loopKey(candidate) === key),
      );
    });
}

/**
 * Checks a rewrite of `path` from `before` to `after`. A forget is accepted as written apart from the budget and
 * secrets (the user asked for the deletion, 📌 lines included), and a forget that does not grow the file passes the
 * budget even when the file was already over it (a journal is). An archive/ target is exempt from the deletion ratio
 * only. `resolvedNow`: NOW rows a checkpoint removed on purpose, not missing open items.
 */
export function validateRewrite(
  path: string,
  before: string,
  after: string,
  options: { forget?: boolean; resolvedNow?: readonly string[] } = {},
): RewriteValidation {
  const problems: string[] = [];
  const tokens = estimateTokens(after);
  const shrinks = options.forget && tokens <= estimateTokens(before);
  if (tokens > budgetFor(path) && !shrinks) problems.push(`Over budget (${tokens}/${budgetFor(path)} tokens)`);
  if (hasSecretLine(after)) problems.push('Contains sensitive information');
  if (options.forget) return { ok: problems.length === 0, problems };
  const old = nonEmptyLines(before);
  const next = nonEmptyLines(after);
  const present = new Set(next);
  for (const line of old) if (line.includes('📌') && !present.has(line)) problems.push(`Missing 📌 entry: ${line}`);
  problems.push(...validateStructure(path, after));
  const deleted = deletedLines(path, old, next);
  if (!path.startsWith('archive/') && deleted > old.length / 3)
    problems.push(`More than one third of lines deleted (${deleted}/${old.length})`);
  if (path === 'NOW.md') {
    const resolved = new Set((options.resolvedNow ?? []).map(normalize));
    for (const line of missingNowItems(old, next, resolved)) problems.push(`Missing open NOW item: ${line}`);
  }
  return { ok: problems.length === 0, problems };
}

/**
 * Checks a user's own edit of `path` (System Files): it stays within the budget (or does not grow a file that is over
 * it already), holds nothing sensitive, and keeps a people page's or domain profile's fixed format. What the user
 * deletes or rewords is theirs to decide, so the deletion ratio, 📌 lines and open NOW items are not checked.
 */
export function validateUserEdit(path: string, before: string, after: string): RewriteValidation {
  const problems: string[] = [];
  const tokens = estimateTokens(after);
  if (tokens > budgetFor(path) && tokens > estimateTokens(before))
    problems.push(`Over budget (${tokens}/${budgetFor(path)} tokens)`);
  if (hasSecretLine(after)) problems.push('Contains sensitive information');
  problems.push(...validateStructure(path, after));
  return { ok: problems.length === 0, problems };
}

/**
 * The NOW.md rewrite guard: every row the rewrite adds must be an open `- [ ]` item that is not a standing rule, at
 * most one per candidate, and it carries a date (the host appends today's when the model left it out). Ticked, moved
 * and unchanged rows are not "added".
 */
export function guardNowRewrite(
  before: string,
  after: string,
  candidates: number,
  today: string,
): { content: string; problems: string[] } {
  const key = (line: string) =>
    loopKey(line)
      .replace(/\s*(?:→|->).*$/u, '')
      .replace(/(?:\s*[(（]\d{4}-\d{2}-\d{2}[)）])+$/u, '');
  const beforeLines = before.split(/\r?\n/u).filter(line => line.trim());
  const old = new Set(beforeLines.map(normalize));
  const oldKeys = new Set(beforeLines.map(key));
  const problems: string[] = [];
  let added = 0;
  const lines = after.split(/\r?\n/u).map(line => {
    if (!line.trim() || old.has(normalize(line)) || oldKeys.has(key(line)) || /^#/u.test(line.trim())) return line;
    added++;
    if (!/^[-*+]\s+\[ \]\s+\S/u.test(line.trim())) {
      problems.push(`New NOW rows must be open items “- [ ] …”: ${normalize(line).slice(0, 60)}`);
      return line;
    }
    if (isStandingRule(key(line)))
      problems.push(`Standing preferences or rules do not belong in NOW.md: ${normalize(line).slice(0, 60)}`);
    return /[(（]\d{4}-\d{2}-\d{2}[)）]\s*$/u.test(line) ? line : `${line.trimEnd()} (${today})`;
  });
  if (added > candidates) problems.push(`NOW has ${added} new rows, more than ${candidates} candidates`);
  return { content: lines.join('\n'), problems };
}
