// Runs the host in a container (apps/host/docker, Compose project `mose`) that stays up in the background.
//   pnpm host:docker            build from this checkout, (re)start it and open the page
//   pnpm host:docker --no-open  the same, printing the address only
//   MOSE_HOST_PORT=8788 pnpm host:docker   the same on another port of this computer
//   MOSE_SCHEDULE_MIN_INTERVAL=2 pnpm host:docker   recurring tasks may run every 2 minutes (to try them)
//   MOSE_LAN=on pnpm host:docker   also devices on the home network (the iOS app), at this computer's LAN address
//   MOSE_PUBLIC_URL=https://pi.example.ts.net pnpm host:docker
//                               the same, behind your own proxy (e.g. Tailscale Funnel) on that address; it wins over
//                               Settings → Devices → Remote access
//   pnpm host:docker logs -f    any other `docker compose` arguments (logs, stop, down, ps…); down, stop, restart, rm,
//                               ps, logs and kill also cover the tailscale service (Remote access), which has a
//                               profile; up does not, so it never starts it
// State lives in ~/.mose-next (MOSE_STATE_DIR overrides). AI_GATEWAY_API_KEY, MOSE_MODEL, MOSE_LAN, MOSE_PUBLIC_URL and
// MOSE_TRUSTED_PROXIES come from the environment or the repository's .env; the key is passed to the container and
// never printed.
//
// LAN access: the container cannot see this computer's network, so this script reads its LAN addresses (as the host's
// own switch does, lan.ts) and hands them over as the only Host names besides localhost the host takes (DNS
// rebinding stays refused), and publishes the port on every address. A new address (another network, a new DHCP
// lease) needs this run again.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { lanAddresses } from '../src/server/lan.ts';
import { parsePublicUrl } from '../src/server/public-url.ts';

const repo = resolve(import.meta.dirname, '../../..');
const PORT = process.env.MOSE_HOST_PORT || '8787';
const PAGE = `http://127.0.0.1:${PORT}/`;
// Docker Desktop's daemon reaches a Windows drive at /run/desktop/mnt/host/<drive>/; elsewhere the path is the same.
const daemonPath = path =>
  process.platform === 'win32'
    ? `/run/desktop/mnt/host/${path[0].toLowerCase()}${path.slice(2).replaceAll('\\', '/')}`
    : path;

/** KEY=value lines of the repository's .env (no expansion, optional quotes). */
function dotenv(file) {
  const values = {};
  if (!existsSync(file)) return values;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (match) values[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return values;
}

const noOpen = process.argv.includes('--no-open');
const args = process.argv.slice(2).filter(arg => arg !== '--no-open');
const stateDir = process.env.MOSE_STATE_DIR ?? join(homedir(), '.mose-next');
mkdirSync(stateDir, { recursive: true });
const fromFile = dotenv(join(repo, '.env'));
const gatewayKey = process.env.AI_GATEWAY_API_KEY || fromFile.AI_GATEWAY_API_KEY || '';
const model = process.env.MOSE_MODEL || fromFile.MOSE_MODEL || '';
const lan = /^(on|1|true|yes)$/i.test(process.env.MOSE_LAN || fromFile.MOSE_LAN || '');
const lanIps = lan ? lanAddresses() : [];
// A wrong MOSE_PUBLIC_URL stops here, before anything starts (the host checks it again, with MOSE_TRUSTED_PROXIES).
const publicSetting = process.env.MOSE_PUBLIC_URL || fromFile.MOSE_PUBLIC_URL || '';
let publicUrl = '';
try {
  publicUrl = publicSetting.trim() ? parsePublicUrl(publicSetting).url : '';
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
const trustedProxies = process.env.MOSE_TRUSTED_PROXIES || fromFile.MOSE_TRUSTED_PROXIES || '';
// No account yet: this computer only, so nobody else on the network can create it first.
const accountMissing = !existsSync(join(stateDir, 'account.json'));
const lanHosts =
  lanIps.length && !accountMissing
    ? [...lanIps, `${hostname().toLowerCase()}.local`].map(name => `${name}:${PORT}`)
    : [];

const compose = composeArgs =>
  spawnSync('docker', ['compose', '-f', join(repo, 'apps/host/docker/compose.yaml'), ...composeArgs], {
    stdio: 'inherit',
    env: {
      ...process.env,
      MOSE_DAEMON_REPO: daemonPath(repo),
      MOSE_STATE_SOURCE: stateDir,
      HOST_TIME_ZONE: Intl.DateTimeFormat().resolvedOptions().timeZone,
      AI_GATEWAY_API_KEY: gatewayKey,
      MOSE_MODEL: model,
      MOSE_HOST_PORT: PORT,
      MOSE_HOST_BIND: lanHosts.length ? '0.0.0.0' : '127.0.0.1',
      MOSE_LAN_HOSTS: lanHosts.join(','),
      MOSE_PUBLIC_URL: publicUrl,
      MOSE_TRUSTED_PROXIES: trustedProxies,
    },
  });

// The tailscale service has a profile (only Remote access starts it). Commands on what runs include it, so `down`
// also stops and removes it; `up` and the rest stay without it.
const withProfiles = ['down', 'stop', 'restart', 'rm', 'ps', 'logs', 'kill'];
if (args.length) process.exit(compose(withProfiles.includes(args[0]) ? ['--profile', '*', ...args] : args).status ?? 1);

if (lan && !lanIps.length) console.log('MOSE_LAN is on, but this computer has no LAN address: this computer only.');
if (lanIps.length && accountMissing)
  console.log('MOSE_LAN waits for the account: create it on this computer first, then run this again.');
if (!gatewayKey)
  console.log('AI_GATEWAY_API_KEY is not set (environment or .env): the chat opens, but Send stays blocked.');
const up = compose(['up', '-d', '--build', '--remove-orphans']);
if (up.status !== 0) process.exit(up.status ?? 1);

// The first start builds the box images inside the container before the page answers, which can take minutes.
console.log('\nWaiting for the host to start (follow it with pnpm host:docker logs -f)…');
const ready = await (async () => {
  for (const deadline = Date.now() + 20 * 60_000; Date.now() < deadline; ) {
    try {
      if ((await fetch(PAGE, { signal: AbortSignal.timeout(2000) })).ok) return true;
    } catch {
      /* not listening yet */
    }
    await new Promise(next => setTimeout(next, 1000));
  }
  return false;
})();
console.log(
  ready
    ? `\nMose is ready: ${PAGE}\nThe first visit creates the account.${
        lanHosts.length
          ? `\nOn the home network (the iOS app): ${lanIps.map(ip => `http://${ip}:${PORT}/`).join('  ')}` +
            '\nIf a phone cannot reach it, allow Docker through the firewall for private networks.'
          : ''
      }${
        publicUrl
          ? `\nOn the internet (MOSE_PUBLIC_URL, protected only by the account password): ${publicUrl}`
          : '\nFrom anywhere: Settings → Devices → Remote access, with Tailscale.'
      }`
    : `\nThe host is not answering yet; check pnpm host:docker logs -f, then open ${PAGE}`,
);
if (ready && !noOpen) {
  const [command, commandArgs] =
    process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '""', PAGE]]
      : process.platform === 'darwin'
        ? ['open', [PAGE]]
        : ['xdg-open', [PAGE]];
  spawn(command, commandArgs, { stdio: 'ignore', detached: true, windowsHide: true })
    .on('error', () => console.log('Could not open the browser automatically; use the link above'))
    .unref();
}
