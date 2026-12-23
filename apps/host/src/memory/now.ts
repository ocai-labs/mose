// NOW.md changes a checkpoint asks for. NOW holds open items only:
// `- [ ] concrete action or event (YYYY-MM-DD)`. A checkpoint may add a row, tick one (`done`) or drop one (`remove`);
// done and remove only touch a row whose text matches, so a change never rewrites anything else. The host appends
// exactly one date to an added row (the model may echo one), refuses standing rules ("from now on always …": they
// belong in USER/AGENTS, not NOW), never adds a secret, and never ticks or removes a pinned (📌) row. The caller
// still checks the result like any rewrite (validate.ts), with the removed rows exempt from "missing open item".
import { containsSecrets } from './secrets.ts';

export type NowOp = 'add' | 'done' | 'remove';

export interface NowChange {
  op: NowOp;
  text: string;
}

export interface NowOptions {
  /** The user's local date, appended to added rows. */
  today: string;
  /** Standing rules are refused as NOW rows. */
  isStandingRule(text: string): boolean;
}

const MARKER = /^[-*+]\s*(?:\[[ xX]\]\s*)?/u;
const DATES = /(?:\s*[(（]\d{4}-\d{2}-\d{2}[)）])+\s*$/u;

/** A row's text without its list marker, checkbox and trailing dates. */
export const nowRowText = (line: string): string =>
  line.replace(/\s+/gu, ' ').trim().replace(MARKER, '').replace(DATES, '').trim();

/** Rows compare after NFKC, case-folding and with no whitespace. */
const rowKey = (line: string): string => nowRowText(line).normalize('NFKC').toLocaleLowerCase().replace(/\s+/gu, '');

/** The open (`- [ ]`) rows of NOW.md, as the prompt lists them so done/remove can quote them. */
export function openNowRows(now: string, limit = 30): string[] {
  return now
    .split(/\r?\n/u)
    .filter(line => /^[-*+]\s*\[ \]/u.test(line))
    .map(line => line.trim())
    .slice(0, limit);
}

/** NOW.md after the changes, whether anything changed, and the rows removed on purpose. */
export function applyNowChanges(
  now: string,
  changes: readonly NowChange[],
  options: NowOptions,
): { content: string; changed: boolean; removed: string[] } {
  const lines = now.trimEnd().split(/\r?\n/u);
  const removed: string[] = [];
  let changed = false;
  for (const change of changes) changed = applyOne(lines, change, options, removed) || changed;
  return { content: `${lines.join('\n')}\n`, changed, removed };
}

/** Applies one change to `lines` in place (a removed row goes to `removed`); whether it changed anything. */
function applyOne(lines: string[], change: NowChange, options: NowOptions, removed: string[]): boolean {
  const text = nowRowText(change.text);
  if (!text || containsSecrets(text)) return false;
  const key = rowKey(text);
  const index = lines.findIndex(line => MARKER.test(line.trim()) && rowKey(line) === key);
  if (change.op === 'add') {
    if (index >= 0 || options.isStandingRule(text)) return false;
    lines.push(`- [ ] ${text} (${options.today})`);
    return true;
  }
  const line = lines[index];
  if (line === undefined || line.includes('📌')) return false;
  if (change.op === 'done') {
    lines[index] = line.replace(MARKER, '- [x] ');
    return lines[index] !== line;
  }
  lines.splice(index, 1);
  removed.push(line);
  return true;
}
