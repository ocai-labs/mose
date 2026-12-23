// The Tailscale sidecar: the `tailscale` service in the host's own Compose project
// (apps/host/docker/compose.yaml), which joins the user's tailnet as its own machine, `mose`, and forwards
// https://mose.<tailnet>.ts.net to the host with Tailscale Serve or Funnel.
//
// - It has the profile `tailscale`, so `pnpm host:docker` (plain `up`) never starts it; the host starts and removes it
//   through the Docker socket it already has (it drives the box through it too): `docker compose -p <its project> -f <this checkout's compose.yaml>
//   --profile tailscale up -d tailscale` / `rm -sf tailscale`, and queries it with `exec -T tailscale …`.
// - It is on the project's default network beside `host`, so Serve and Funnel forward to http://host:<port> (Compose's
//   name for the host service, which follows a recreated host container), and the host trusts X-Forwarded-Proto from
//   the sidecar's address on that network.
// - Userspace networking (tailscaled --tun=userspace-networking): no /dev/net/tun and no capabilities, the same on
//   Docker Desktop, the Pi and Linux. It runs tailscaled directly, not the image's containerboot: containerboot gives
//   `tailscale up` 60 seconds to be signed in and then exits, too short for someone reading a QR code. The host asks
//   for the sign-in itself (`tailscale up`, detached) and reads the link from `tailscale status --json` (AuthURL).
// - Its state (machine key, sign-in, Serve config) is on the project's named volume tailscale-state: removing the
//   container keeps the sign-in, Sign out removes the volume too.
// Only for the host in its container (pnpm host:docker): with pnpm start there is no Compose project to add it to.
import { resolve } from 'node:path';
import { type BoxCompose, collect, defaultSpawn, type Spawn } from '../box/compose.ts';

/** A `docker …` command with its output collected (a timeout kills it and answers code null). */
export type DockerRun = BoxCompose['run'];

/** `docker <prefix> <args>`. */
export function dockerRunner(prefix: string[] = [], start: Spawn = defaultSpawn): DockerRun {
  return (args, options) => collect(start('docker', [...prefix, ...args]), options);
}

/** The service and its volume, as compose.yaml names them. */
export const TAILSCALE_SERVICE = 'tailscale';
export const TAILSCALE_VOLUME = 'tailscale-state';
/** The machine's name in the tailnet; Tailscale adds -1, -2… when the tailnet already has a `mose`. */
export const TAILSCALE_HOSTNAME = 'mose';
/** This checkout's compose.yaml for the host, as this process sees it (/repo/apps/host/docker/compose.yaml in the image). */
export const HOST_COMPOSE_FILE = resolve(import.meta.dirname, '../../docker/compose.yaml');

/** The Compose project and service this process's container belongs to. */
export interface HostContainer {
  project: string;
  service: string;
}

/** Reads the Compose labels of this process's container (its hostname is the container id); throws without them. */
export async function hostContainer(docker: DockerRun, self: string): Promise<HostContainer> {
  const seen = await docker([
    'container',
    'inspect',
    '--format',
    '{{index .Config.Labels "com.docker.compose.project"}}|{{index .Config.Labels "com.docker.compose.service"}}',
    self,
  ]);
  const [project, service] = seen.code === 0 ? seen.stdout.trim().split('|') : [];
  if (!project || !service)
    throw new Error(
      seen.code === 0 ? 'This host container was not started by Docker Compose' : lastLine(seen.stderr) || 'no answer',
    );
  return { project, service };
}

/** `docker compose` arguments for the host's project with the tailscale profile on. */
export const composePrefix = (project: string, files: string[] = [HOST_COMPOSE_FILE]) => [
  'compose',
  '-p',
  project,
  ...files.flatMap(file => ['-f', file]),
  '--profile',
  'tailscale',
];

/** `tailscale status --json`, the parts the host uses. */
export interface TailscaleStatus {
  /** NoState, NeedsLogin, NeedsMachineAuth, Stopped, Starting, Running. */
  backendState: string;
  /** The sign-in link while BackendState is NeedsLogin and a login was asked for. */
  authUrl?: string;
  /** mose.tailnet.ts.net, without the trailing dot; set once signed in. */
  dnsName?: string;
}

/** The status JSON as TailscaleStatus; throws on anything else. */
export function parseStatus(json: string): TailscaleStatus {
  const value = JSON.parse(json) as { BackendState?: unknown; AuthURL?: unknown; Self?: { DNSName?: unknown } };
  if (typeof value?.BackendState !== 'string') throw new Error('tailscale status has no BackendState');
  const authUrl = typeof value.AuthURL === 'string' && /^https:\/\//.test(value.AuthURL) ? value.AuthURL : undefined;
  const dns = typeof value.Self?.DNSName === 'string' ? value.Self.DNSName.replace(/\.$/, '') : '';
  return {
    backendState: value.BackendState,
    ...(authUrl ? { authUrl } : {}),
    ...(dns ? { dnsName: dns.toLowerCase() } : {}),
  };
}

/**
 * The link Tailscale prints when the tailnet does not allow Serve (HTTPS certificates) or Funnel for this machine yet:
 * the admin console's enable page (login.tailscale.com/f/…), or the help page older versions print. Undefined when
 * the output holds no such link.
 */
export function enableLink(output: string): string | undefined {
  const links = [...output.matchAll(/https:\/\/[^\s"'<>]+/g)].map(match => match[0].replace(/[.,;:)]+$/, ''));
  return (
    links.find(link => link.startsWith('https://login.tailscale.com/')) ??
    links.find(link => /^https:\/\/(?:[\w-]+\.)*tailscale\.com\//.test(link))
  );
}

/** One line of a command's output for the page and the log: the last non-empty line, at most 300 characters. */
export function lastLine(output: string): string {
  const lines = output
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean);
  return (lines.at(-1) ?? '').slice(0, 300);
}

export interface SidecarOptions {
  /** `docker compose -p <project> -f compose.yaml --profile tailscale …` (composePrefix). */
  compose: DockerRun;
  /** Plain `docker …`. */
  docker: DockerRun;
  /** Where Serve and Funnel forward to: http://<the host's service>:<port>. */
  target: string;
}

/** The tailscale service: start, remove, and commands inside it. */
export class Sidecar {
  readonly #compose: DockerRun;
  readonly #docker: DockerRun;
  readonly target: string;
  /** The project's names for the volume and default network, from `compose config` (they carry the project name). */
  #names: { volume: string; network: string } | undefined;

  constructor(options: SidecarOptions) {
    this.#compose = options.compose;
    this.#docker = options.docker;
    this.target = options.target;
  }

  /** Starts the service (creating or recreating it as compose.yaml says); throws why not. Never touches `host`. */
  async ensureRunning(): Promise<void> {
    await this.#must(['up', '-d', TAILSCALE_SERVICE], 'Could not start Tailscale', 10 * 60_000);
  }

  /** Whether the service's container runs. */
  async running(): Promise<boolean> {
    const seen = await this.#compose(['ps', '--status', 'running', '-q', TAILSCALE_SERVICE]);
    return seen.code === 0 && seen.stdout.trim() !== '';
  }

  async status(): Promise<TailscaleStatus> {
    const result = await this.exec(['tailscale', 'status', '--json'], 20_000);
    if (result.code !== 0)
      throw new Error(lastLine(result.stderr) || lastLine(result.stdout) || 'tailscale status failed');
    return parseStatus(result.stdout);
  }

  /**
   * Asks tailscaled for a sign-in link (it then shows in status as AuthURL). Detached and cut off after a minute:
   * the link stays valid in tailscaled after the CLI is gone (checked).
   */
  async requestLogin(): Promise<void> {
    await this.#compose(
      ['exec', '-d', TAILSCALE_SERVICE, 'timeout', '60', 'tailscale', 'up', `--hostname=${TAILSCALE_HOSTNAME}`],
      { timeoutMs: 30_000 },
    );
  }

  /**
   * `tailscale serve --bg <target>` or `tailscale funnel --bg <target>`. When the tailnet must allow it first, the CLI
   * prints the admin link and waits; `timeout` inside the container ends that wait (killing `docker compose exec`
   * alone would leave the CLI running in there), and the output carries the link.
   */
  share(mode: 'serve' | 'funnel') {
    return this.exec(['timeout', '20', 'tailscale', mode, '--bg', this.target], 40_000);
  }

  /** Stops sharing; fine to fail when nothing is shared or the machine is signed out. */
  resetShare() {
    return this.exec(['tailscale', 'serve', 'reset'], 20_000);
  }

  logout() {
    return this.exec(['tailscale', 'logout'], 30_000);
  }

  /** Stops and removes the container; the volume (the sign-in) stays. */
  async remove(): Promise<void> {
    await this.#must(['rm', '-sf', TAILSCALE_SERVICE], 'Could not remove the Tailscale container');
  }

  /** Removes the container and its volume: the sign-in and machine key are gone. */
  async forget(): Promise<void> {
    await this.remove();
    const { volume } = await this.#projectNames();
    const removed = await this.#docker(['volume', 'rm', '-f', volume], { timeoutMs: 60_000 });
    if (removed.code !== 0) throw new Error(`Could not remove ${volume}: ${lastLine(removed.stderr)}`);
  }

  /** The sidecar's address on the project's default network, as the host sees its requests; undefined when not known. */
  async address(): Promise<string | undefined> {
    const id = await this.#compose(['ps', '-q', TAILSCALE_SERVICE]);
    const container = id.code === 0 ? id.stdout.trim().split('\n')[0] : '';
    if (!container) return undefined;
    const { network } = await this.#projectNames();
    const seen = await this.#docker([
      'container',
      'inspect',
      '--format',
      `{{with index .NetworkSettings.Networks "${network}"}}{{.IPAddress}}{{end}}`,
      container,
    ]);
    const address = seen.code === 0 ? seen.stdout.trim() : '';
    return address || undefined;
  }

  exec(command: string[], timeoutMs: number) {
    return this.#compose(['exec', '-T', TAILSCALE_SERVICE, ...command], { timeoutMs });
  }

  async #projectNames() {
    if (this.#names) return this.#names;
    const config = await this.#compose(['config', '--format', 'json']);
    if (config.code !== 0) throw new Error(`Could not read compose.yaml: ${lastLine(config.stderr)}`);
    const parsed = JSON.parse(config.stdout) as {
      volumes?: Record<string, { name?: string }>;
      networks?: Record<string, { name?: string }>;
    };
    const volume = parsed.volumes?.[TAILSCALE_VOLUME]?.name;
    const network = parsed.networks?.default?.name;
    if (!volume || !network) throw new Error(`compose.yaml has no ${TAILSCALE_VOLUME} volume or default network`);
    this.#names = { volume, network };
    return this.#names;
  }

  async #must(args: string[], what: string, timeoutMs = 60_000) {
    const result = await this.#compose(args, { timeoutMs });
    if (result.code !== 0) {
      const why = lastLine(result.stderr) || lastLine(result.stdout) || (result.code === null ? 'timed out' : '');
      throw new Error(why ? `${what}: ${why}` : what);
    }
  }
}
