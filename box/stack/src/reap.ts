import { readdirSync, readFileSync } from 'node:fs';

// Run by the host with `docker compose exec -T agent-core node /app/reap.mjs --owner=<id>` before it starts a new
// browser-tools runner and when it closes one. Killing the host-side `docker exec` client does not reliably end the
// process it started, and agent-core has a small pids limit: TERM every runner started with this owner tag, then
// KILL the survivors. node:slim has no pkill.

export const RUNNER = '/app/browser-tools.mjs';
const OWNER = /^--owner=[A-Za-z0-9_-]{1,64}$/;

/** Whether a /proc/<pid>/cmdline (NUL-separated argv) is a browser-tools runner of this owner tag. */
export function isOwnedRunner(cmdline: string, owner: string): boolean {
  const args = cmdline.split('\0');
  return args.includes(RUNNER) && args.includes(owner);
}

export function findRunners(owner: string, self = process.pid, proc = '/proc'): number[] {
  const pids: number[] = [];
  for (const name of readdirSync(proc)) {
    if (!/^\d+$/.test(name) || Number(name) === self) continue;
    try {
      if (isOwnedRunner(readFileSync(`${proc}/${name}/cmdline`, 'utf8'), owner)) pids.push(Number(name));
    } catch {
      /* The process ended while we looked. */
    }
  }
  return pids;
}

if (process.argv[1]?.endsWith('reap.mjs')) {
  const owner = process.argv.slice(2).find(arg => arg.startsWith('--owner='));
  if (!owner || !OWNER.test(owner)) {
    process.stderr.write('usage: node /app/reap.mjs --owner=<id>\n');
    process.exit(2);
  }
  const kill = (signal: NodeJS.Signals) => {
    const found = findRunners(owner);
    for (const pid of found)
      try {
        process.kill(pid, signal);
      } catch {
        /* Already gone. */
      }
    return found.length;
  };
  if (kill('SIGTERM')) setTimeout(() => kill('SIGKILL'), 1500);
}
