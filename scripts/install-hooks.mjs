// Runs on `pnpm install` (the root `prepare` script): points git at the repository's own hooks in .githooks.
// Outside a git checkout (the host image's `pnpm install`) there is nothing to set, so it does nothing.
import { spawnSync } from 'node:child_process';

const inCheckout = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { encoding: 'utf8' });
if (inCheckout.status === 0 && inCheckout.stdout.trim() === 'true') {
  const set = spawnSync('git', ['config', 'core.hooksPath', '.githooks'], { stdio: 'inherit' });
  process.exit(set.status ?? 1);
}
