// The commit-msg hook (.githooks/commit-msg): a commit message follows Conventional Commits,
// `type(scope)!: summary`, so the log says what kind of change each commit is.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const TYPES = ['feat', 'fix', 'refactor', 'perf', 'test', 'docs', 'build', 'ci', 'chore', 'style', 'revert'];
const MAX_HEADER = 100;
const HEADER = new RegExp(`^(?:${TYPES.join('|')})(?:\\([a-z0-9][a-z0-9-]*(?:,[a-z0-9][a-z0-9-]*)*\\))?!?: \\S`);
/** Messages git writes itself: merges, reverts, and fixup/squash commits for a later autosquash. */
const GENERATED = /^(?:Merge |Revert "|fixup! |squash! |amend! )/;

/** The problem with a commit message, or undefined when it is fine. Comment lines are what git strips. */
export function commitMessageProblem(text) {
  const lines = text
    .split(/\r?\n/)
    .filter(line => !line.startsWith('#'))
    .map(line => line.trimEnd());
  while (lines.length && !lines[0]) lines.shift();
  const header = lines[0];
  if (!header) return 'The commit message is empty.';
  if (GENERATED.test(header)) return undefined;
  if (!HEADER.test(header))
    return `The first line must be "type(scope): summary" (scope optional), with type one of: ${TYPES.join(', ')}.`;
  if (header.length > MAX_HEADER) return `The first line is ${header.length} characters; keep it to ${MAX_HEADER}.`;
  if (lines.length > 1 && lines[1]) return 'Leave a blank line between the first line and the body.';
  return undefined;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const file = process.argv[2];
  if (!file) {
    console.error('usage: node scripts/commit-msg.mjs <commit message file>');
    process.exit(2);
  }
  const problem = commitMessageProblem(readFileSync(file, 'utf8'));
  if (problem) {
    console.error(`commit-msg: ${problem}\n  e.g. "refactor: split the console" or "feat(host): add the scheduler"`);
    process.exit(1);
  }
}
