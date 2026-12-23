import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RemoteAccessState } from '@mose/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecResult } from '../../src/box/compose.ts';
import { type PublicAccess, PublicAccessSource } from '../../src/server/public-url.ts';
import { type RemoteAccessSetting, UserSettings } from '../../src/server/settings.ts';
import { RemoteAccess } from '../../src/tailscale/remote-access.ts';
import {
  composePrefix,
  enableLink,
  HOST_COMPOSE_FILE,
  hostContainer,
  parseStatus,
  Sidecar,
} from '../../src/tailscale/sidecar.ts';

const dnsName = 'mose.tail1234.ts.net';
const loginUrl = 'https://login.tailscale.com/a/1a2b3c';
const funnelEnable = 'https://login.tailscale.com/f/funnel?node=nXYZ';
const target = 'http://host:8787';
const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '' });
const fail = (stderr: string, code: number | null = 1): ExecResult => ({ code, stdout: '', stderr });

/**
 * The host's Compose project as the host sees it through `docker compose … --profile tailscale` and `docker`: the
 * tailscale service's container, its volume, and tailscaled's answers. Every call is recorded.
 */
class FakeProject {
  calls: string[][] = [];
  /** The tailscale container; a new one (and a new address) on every create. */
  container: { id: string; running: boolean; ip: string } | undefined;
  created = 0;
  volume = false;
  backend = 'NoState';
  authUrl = '';
  dns = '';
  loginAsks = 0;
  /** Signs in as soon as a login is asked for, as if the user had already scanned the code. */
  signInOnAsk = false;
  funnelAllowed = false;
  shared: { mode: string; target: string } | undefined;
  /** Makes `tailscale status` fail while tailscaled starts. */
  statusFails = 0;
  dockerDown = false;

  /** `docker compose -p mose -f compose.yaml --profile tailscale …`, the prefix left out. */
  compose = async (args: string[]): Promise<ExecResult> => {
    this.calls.push(['compose', ...args]);
    if (this.dockerDown) return fail('Cannot connect to the Docker daemon at unix:///var/run/docker.sock.');
    const [command, ...rest] = args;
    if (command === 'up') {
      if (!this.container) {
        this.created++;
        this.container = { id: `c${this.created}`, running: true, ip: `172.20.0.${this.created + 2}` };
        this.volume = true;
        this.authUrl = '';
      } else if (!this.container.running) this.container.running = true;
      this.backend = this.dns ? 'Running' : 'NeedsLogin';
      return ok();
    }
    if (command === 'ps') {
      const runningOnly = rest.includes('running');
      return ok(this.container && (!runningOnly || this.container.running) ? `${this.container.id}\n` : '');
    }
    if (command === 'rm') {
      this.container = undefined;
      return ok();
    }
    if (command === 'config')
      return ok(
        JSON.stringify({
          name: 'mose',
          networks: { default: { name: 'mose_default' } },
          volumes: { 'tailscale-state': { name: 'mose_tailscale-state' } },
        }),
      );
    if (command === 'exec') {
      const detached = rest[0] === '-d' || rest[0] === '-T';
      const inner = rest.slice(detached ? 2 : 1);
      if (!this.container?.running) return fail('service "tailscale" is not running');
      const cli = inner[0] === 'timeout' ? inner.slice(2) : inner;
      if (cli[1] === 'up') {
        this.loginAsks++;
        if (this.signInOnAsk) this.signIn();
        else this.authUrl = loginUrl;
        return ok();
      }
      if (cli[1] === 'status') {
        if (this.statusFails > 0) {
          this.statusFails--;
          return fail('failed to connect to local tailscaled; it doesn’t appear to be running');
        }
        return ok(
          JSON.stringify({
            BackendState: this.backend,
            AuthURL: this.backend === 'NeedsLogin' ? this.authUrl : '',
            Self: { DNSName: this.dns ? `${this.dns}.` : '' },
          }),
        );
      }
      if (cli[1] === 'serve' && cli[2] === 'reset') {
        this.shared = undefined;
        return this.backend === 'Running' ? ok() : fail('sending serve config: updating config: netMap is nil');
      }
      if (cli[1] === 'serve' || cli[1] === 'funnel') {
        if (cli[1] === 'funnel' && !this.funnelAllowed)
          return {
            code: 124,
            stdout: `Funnel is not enabled on your tailnet.\nTo enable, visit:\n\n         ${funnelEnable}\n`,
            stderr: '',
          };
        this.shared = { mode: cli[1], target: cli[3]! };
        return ok(`Available on the internet:\n\nhttps://${this.dns}/\n|-- proxy ${cli[3]}\n`);
      }
      if (cli[1] === 'logout') {
        this.backend = 'NeedsLogin';
        this.dns = '';
        return ok();
      }
    }
    return fail(`unexpected: docker compose ${args.join(' ')}`);
  };

  /** Plain `docker …`. */
  docker = async (args: string[]): Promise<ExecResult> => {
    this.calls.push(['docker', ...args]);
    if (this.dockerDown) return fail('Cannot connect to the Docker daemon at unix:///var/run/docker.sock.');
    if (args[0] === 'container' && args[1] === 'inspect') {
      if (!this.container || args.at(-1) !== this.container.id) return fail('No such container');
      return ok(args[3]!.includes('"mose_default"') ? `${this.container.ip}\n` : '\n');
    }
    if (args[0] === 'volume' && args[1] === 'rm' && args.at(-1) === 'mose_tailscale-state') {
      this.volume = false;
      this.dns = '';
      return ok();
    }
    return fail(`unexpected: docker ${args.join(' ')}`);
  };

  signIn() {
    this.backend = 'Running';
    this.dns = dnsName;
    this.authUrl = '';
  }
  ran(...prefix: string[]) {
    return this.calls.filter(call => prefix.every((part, i) => call[i] === part));
  }
  ranTailscale(...command: string[]) {
    return this.calls.filter(call => {
      // After the service name: the tailscale CLI (maybe behind `timeout N`).
      const at = call.indexOf('tailscale', 4);
      return call[1] === 'exec' && at > 0 && command.every((part, i) => call[at + 1 + i] === part);
    });
  }
}

const opened: RemoteAccess[] = [];
afterEach(() => {
  for (const remote of opened.splice(0)) remote.close();
});

function setup(options: { saved?: RemoteAccessSetting; env?: PublicAccess; project?: FakeProject } = {}) {
  const project = options.project ?? new FakeProject();
  let saved: RemoteAccessSetting = options.saved ?? { on: false };
  const store = {
    remoteAccess: () => saved,
    setRemoteAccess: (value: RemoteAccessSetting) => {
      saved = value;
    },
  };
  const publicAccess = new PublicAccessSource(options.env);
  const states: RemoteAccessState[] = [];
  const remote = new RemoteAccess({
    sidecar: new Sidecar({ compose: project.compose, docker: project.docker, target }),
    store,
    publicAccess,
    pollMs: { waiting: 5, connected: 20 },
  });
  remote.onChange(state => states.push(state));
  opened.push(remote);
  return { project, remote, publicAccess, states, saved: () => saved };
}

/** Waits until the state matches. */
async function until(remote: RemoteAccess, predicate: (state: RemoteAccessState) => boolean, timeout = 2000) {
  const deadline = Date.now() + timeout;
  while (!predicate(remote.state())) {
    if (Date.now() > deadline) throw new Error(`timed out; state is ${JSON.stringify(remote.state())}`);
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  return remote.state();
}
const trusted = (publicAccess: PublicAccessSource) => [...(publicAccess.current()?.trustedProxies ?? [])];

describe('the tailscale service in compose.yaml', () => {
  const file = readFileSync(HOST_COMPOSE_FILE, 'utf8');
  const service = file.slice(file.indexOf('\n  tailscale:'), file.indexOf('\nvolumes:'));

  it('is pinned by digest, behind a profile, userspace with no capabilities, its state on a named volume', () => {
    expect(service).toMatch(/\n {4}image: tailscale\/tailscale:v[\d.]+@sha256:[a-f0-9]{64}\n/);
    expect(service).toContain('profiles: [tailscale]');
    expect(service).toContain('entrypoint: [tailscaled, --tun=userspace-networking, --statedir=/var/lib/tailscale]');
    expect(service).toContain('cap_drop: [ALL]');
    expect(service).toContain('no-new-privileges:true');
    expect(service).toContain('restart: unless-stopped');
    expect(service).toContain('hostname: mose');
    expect(service).toContain('- tailscale-state:/var/lib/tailscale');
    expect(file).toMatch(/\nvolumes:\n {2}tailscale-state:\n/);
    expect(service).not.toMatch(/privileged|\/dev\/net\/tun|NET_ADMIN|ports:|networks:/);
    // No variables: the host's compose and pnpm host:docker see the same service.
    expect(service).not.toContain('${');
  });

  it('gives the host container every variable Compose requires, since the host runs compose on this file', () => {
    const required = [...file.matchAll(/\$\{(\w+):\?/g)].map(match => match[1]!);
    expect(new Set(required)).toEqual(new Set(['MOSE_DAEMON_REPO', 'MOSE_STATE_SOURCE']));
    for (const name of required) expect(file).toMatch(new RegExp(`\\n {6}${name}: \\$\\{${name}:\\?`));
  });

  it('is driven as the host project with the tailscale profile', () => {
    expect(composePrefix('mose')).toEqual(['compose', '-p', 'mose', '-f', HOST_COMPOSE_FILE, '--profile', 'tailscale']);
    expect(HOST_COMPOSE_FILE.replaceAll('\\', '/')).toMatch(/\/apps\/host\/docker\/compose\.yaml$/);
  });

  it("finds the host's project and service from its container's Compose labels", async () => {
    const answers: ExecResult[] = [ok('mose|host\n'), ok('|\n'), fail('Error: No such container: abc')];
    const docker = async () => answers.shift()!;
    expect(await hostContainer(docker, 'abc')).toEqual({ project: 'mose', service: 'host' });
    await expect(hostContainer(docker, 'abc')).rejects.toThrow(/not started by Docker Compose/);
    await expect(hostContainer(docker, 'abc')).rejects.toThrow(/No such container/);
  });
});

describe('tailscale output', () => {
  it('reads the sign-in link and machine name from tailscale status --json', () => {
    expect(
      parseStatus(JSON.stringify({ BackendState: 'NeedsLogin', AuthURL: loginUrl, Self: { DNSName: '' } })),
    ).toEqual({ backendState: 'NeedsLogin', authUrl: loginUrl });
    expect(
      parseStatus(JSON.stringify({ BackendState: 'Running', AuthURL: '', Self: { DNSName: 'Mose.Tail.ts.net.' } })),
    ).toEqual({ backendState: 'Running', dnsName: 'mose.tail.ts.net' });
    expect(() => parseStatus('{}')).toThrow();
    expect(() => parseStatus('not json')).toThrow();
  });

  it('finds the link Tailscale prints when the tailnet must allow Serve or Funnel first', () => {
    expect(enableLink(`Funnel is not enabled on your tailnet.\nTo enable, visit:\n\n   ${funnelEnable}\n`)).toBe(
      funnelEnable,
    );
    expect(
      enableLink('Funnel not available; "funnel" node attribute not set. See https://tailscale.com/s/no-funnel.'),
    ).toBe('https://tailscale.com/s/no-funnel');
    expect(enableLink('Available on the internet:\n\nhttps://mose.tail1234.ts.net/\n')).toBeUndefined();
    expect(enableLink('error: something else')).toBeUndefined();
  });
});

describe('remote access', () => {
  it('turns on: starts the tailscale service and shows the sign-in link', async () => {
    const { project, remote, publicAccess, states, saved } = setup();
    expect(remote.state()).toEqual({ state: 'off' });
    void remote.turnOn();
    expect(saved()).toEqual({ on: true });
    expect(remote.state().state).toBe('starting');
    const waiting = await until(remote, state => state.state === 'needs-login');
    expect(waiting).toEqual({ state: 'needs-login', loginUrl });
    expect(states[0]).toEqual({ state: 'starting' });
    expect(project.ran('compose', 'up', '-d', 'tailscale')).toHaveLength(1);
    // Only the tailscale service is named: the host's own service is never touched.
    expect(project.calls.filter(call => call[0] === 'compose' && call.includes('host'))).toEqual([]);
    // The link comes from tailscale up, asked for once, read from the status (never from logs).
    expect(project.loginAsks).toBe(1);
    expect(project.ran('compose', 'logs')).toHaveLength(0);
    expect(publicAccess.current()).toBeUndefined();
  });

  it('once signed in, shares with Serve and makes the machine the public address, trusting the sidecar', async () => {
    const { project, remote, publicAccess, saved } = setup();
    void remote.turnOn();
    await until(remote, state => state.state === 'needs-login');
    project.signIn();
    expect(await until(remote, state => state.state === 'connected')).toEqual({ state: 'connected', dnsName });
    // Signed in but nothing chosen: nothing is shared.
    expect(project.shared).toBeUndefined();
    expect(publicAccess.current()).toBeUndefined();

    void remote.share('serve');
    const on = await until(remote, state => state.url !== undefined);
    expect(on).toEqual({ state: 'connected', mode: 'serve', dnsName, url: `https://${dnsName}/` });
    expect(saved()).toEqual({ on: true, mode: 'serve' });
    expect(project.shared).toEqual({ mode: 'serve', target });
    expect(project.ranTailscale('serve', '--bg', target)).toHaveLength(1);
    expect(publicAccess.kind()).toBe('runtime');
    expect(publicAccess.current()?.url).toBe(`https://${dnsName}/`);
    // Its address on the project's default network.
    expect(trusted(publicAccess)).toEqual([project.container!.ip]);
    // Polling again does not apply it again.
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(project.ranTailscale('serve', '--bg', target)).toHaveLength(1);
  });

  it('trusts the new address when the container is recreated', async () => {
    const { project, remote, publicAccess } = setup({ saved: { on: true, mode: 'serve' } });
    project.signInOnAsk = true;
    void remote.start();
    await until(remote, state => state.url !== undefined);
    const first = project.container!.ip;
    expect(trusted(publicAccess)).toEqual([first]);
    // Recreated behind the host's back (e.g. pnpm host:docker down/up of the profile): same state, new address.
    project.container = { id: 'c9', running: true, ip: '172.20.0.42' };
    await new Promise(resolve => setTimeout(resolve, 80));
    expect(trusted(publicAccess)).toEqual(['172.20.0.42']);
    expect(publicAccess.current()?.url).toBe(`https://${dnsName}/`);
  });

  it('shows the admin link when the tailnet does not allow Funnel, and Try again applies it once allowed', async () => {
    const { project, remote, publicAccess } = setup({ saved: { on: true, mode: 'serve' } });
    project.signInOnAsk = true;
    void remote.start();
    await until(remote, state => state.url !== undefined);

    void remote.share('funnel');
    const refused = await until(remote, state => state.mode === 'funnel' && state.adminUrl !== undefined);
    expect(refused).toMatchObject({ state: 'connected', mode: 'funnel', dnsName, adminUrl: funnelEnable });
    expect(refused.url).toBeUndefined();
    expect(refused.error).toMatch(/does not allow Funnel/);
    // Serve went off first, so nothing is shared and there is no public address.
    expect(project.shared).toBeUndefined();
    expect(publicAccess.current()).toBeUndefined();
    // Not tried again by itself.
    const attempts = project.ranTailscale('funnel').length;
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(project.ranTailscale('funnel')).toHaveLength(attempts);

    project.funnelAllowed = true;
    void remote.share('funnel');
    const on = await until(remote, state => state.url !== undefined);
    expect(on).toEqual({ state: 'connected', mode: 'funnel', dnsName, url: `https://${dnsName}/` });
    expect(project.shared).toEqual({ mode: 'funnel', target });
    expect(publicAccess.current()?.url).toBe(`https://${dnsName}/`);
  });

  it('keeps the public address while switching from Serve to Funnel, so pages that use it stay open', async () => {
    const { project, remote, publicAccess } = setup({ saved: { on: true, mode: 'serve' } });
    project.signInOnAsk = true;
    project.funnelAllowed = true;
    void remote.start();
    await until(remote, state => state.url !== undefined);
    const changes: (string | undefined)[] = [];
    publicAccess.onChange(access => changes.push(access?.url));
    void remote.share('funnel');
    await until(remote, state => state.mode === 'funnel' && state.url !== undefined && !state.busy);
    expect(project.shared?.mode).toBe('funnel');
    expect(changes).toEqual([]);
    expect(publicAccess.current()?.url).toBe(`https://${dnsName}/`);
  });

  it('turns off: stops sharing, removes the container (not the volume), and clears the address and proxy', async () => {
    const { project, remote, publicAccess, saved } = setup({ saved: { on: true, mode: 'serve' } });
    project.signInOnAsk = true;
    void remote.start();
    await until(remote, state => state.url !== undefined);

    await remote.turnOff();
    expect(remote.state()).toEqual({ state: 'off', mode: 'serve' });
    expect(saved()).toEqual({ on: false, mode: 'serve' });
    expect(project.ranTailscale('serve', 'reset').length).toBeGreaterThan(0);
    expect(project.ran('compose', 'rm', '-sf', 'tailscale')).toHaveLength(1);
    expect(project.container).toBeUndefined();
    // The sign-in stays for next time.
    expect(project.volume).toBe(true);
    expect(project.ran('docker', 'volume')).toHaveLength(0);
    expect(publicAccess.current()).toBeUndefined();
    // Nothing polls any more.
    const calls = project.calls.length;
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(project.calls).toHaveLength(calls);

    // On again: the same machine, shared the same way, with no new sign-in.
    void remote.turnOn();
    await until(remote, state => state.url !== undefined);
    expect(project.created).toBe(2);
    expect(trusted(publicAccess)).toEqual([project.container!.ip]);
  });

  it('signs out: logs out, removes the container and the volume Compose names, and forgets the mode', async () => {
    const { project, remote, publicAccess, saved } = setup({ saved: { on: true, mode: 'serve' } });
    project.signInOnAsk = true;
    void remote.start();
    await until(remote, state => state.url !== undefined);

    await remote.signOut();
    expect(project.ranTailscale('logout')).toHaveLength(1);
    expect(project.ran('compose', 'rm', '-sf', 'tailscale')).toHaveLength(1);
    expect(project.ran('docker', 'volume', 'rm', '-f', 'mose_tailscale-state')).toHaveLength(1);
    expect(project.container).toBeUndefined();
    expect(project.volume).toBe(false);
    expect(saved()).toEqual({ on: false });
    expect(remote.state()).toEqual({ state: 'off' });
    expect(publicAccess.current()).toBeUndefined();
  });

  it('after a host restart, starts the service again and applies the saved mode again', async () => {
    const project = new FakeProject();
    // Left from the last run: signed in, the container stopped.
    project.container = { id: 'c0', running: false, ip: '172.20.0.2' };
    project.volume = true;
    project.dns = dnsName;
    const { remote, publicAccess } = setup({ project, saved: { on: true, mode: 'funnel' } });
    project.funnelAllowed = true;
    void remote.start();
    const on = await until(remote, state => state.url !== undefined);
    expect(on).toEqual({ state: 'connected', mode: 'funnel', dnsName, url: `https://${dnsName}/` });
    expect(project.ran('compose', 'up', '-d', 'tailscale')).toHaveLength(1);
    // Applied fresh: whatever the old run left is reset, then Funnel.
    const reset = project.calls.findIndex(call => call.includes('reset'));
    const funnel = project.calls.findIndex(call => call.includes('funnel'));
    expect(reset).toBeGreaterThan(-1);
    expect(funnel).toBeGreaterThan(reset);
    expect(publicAccess.current()?.url).toBe(`https://${dnsName}/`);
  });

  it('does nothing on start when it was off', async () => {
    const { project, remote } = setup();
    await remote.start();
    expect(project.calls).toEqual([]);
    expect(remote.state()).toEqual({ state: 'off' });
  });

  it('waits for a starting tailscaled, and asks for a new link when a restart lost it', async () => {
    const project = new FakeProject();
    project.statusFails = 3;
    const { remote } = setup({ project });
    void remote.turnOn();
    await until(remote, state => state.state === 'needs-login');
    // Restarted behind the host's back: no link until one is asked for again.
    project.backend = 'NeedsLogin';
    project.authUrl = '';
    project.statusFails = 2;
    await until(remote, state => state.state === 'starting');
    await until(remote, state => state.state === 'needs-login', 8000);
    expect(project.loginAsks).toBe(2);
  }, 10_000);

  it('starts the service again when it was removed behind the host', async () => {
    const { project, remote } = setup({ saved: { on: true } });
    void remote.start();
    await until(remote, state => state.state === 'needs-login');
    project.container = undefined;
    await until(remote, () => project.created === 2);
    await until(remote, state => state.state === 'needs-login');
  });

  it('drops the public address when the sign-in is lost, and asks for a new one', async () => {
    const { project, remote, publicAccess } = setup({ saved: { on: true, mode: 'serve' } });
    project.signInOnAsk = true;
    void remote.start();
    await until(remote, state => state.url !== undefined);
    project.signInOnAsk = false;
    // The node key expired.
    project.backend = 'NeedsLogin';
    project.dns = '';
    const lost = await until(remote, state => state.state === 'needs-login');
    expect(lost).toEqual({ state: 'needs-login', mode: 'serve', loginUrl });
    expect(publicAccess.current()).toBeUndefined();
  });

  it('reports Docker trouble as an error and keeps trying', async () => {
    const project = new FakeProject();
    project.dockerDown = true;
    const { remote } = setup({ project });
    void remote.turnOn();
    const failed = await until(remote, state => state.state === 'error');
    expect(failed.error).toMatch(/Could not start Tailscale: Cannot connect to the Docker daemon/);
    project.dockerDown = false;
    await until(remote, state => state.state === 'needs-login');
  });

  it('is off while MOSE_PUBLIC_URL is set, saying why', async () => {
    const env: PublicAccess = {
      url: 'https://pi.example.ts.net/',
      origin: 'https://pi.example.ts.net',
      host: 'pi.example.ts.net',
      trustedProxies: new Set(),
    };
    const { project, remote } = setup({ env, saved: { on: true, mode: 'serve' } });
    await remote.start();
    expect(project.calls).toEqual([]);
    expect(remote.state()).toMatchObject({ state: 'off', unavailable: expect.stringMatching(/MOSE_PUBLIC_URL/) });
    expect(() => remote.turnOn()).toThrow(/MOSE_PUBLIC_URL/);
    expect(() => remote.share('funnel')).toThrow(/MOSE_PUBLIC_URL/);
  });

  it('with pnpm start (no Compose project) is unavailable, saying where it works', async () => {
    const remote = new RemoteAccess({
      store: { remoteAccess: () => ({ on: true, mode: 'serve' }), setRemoteAccess: () => {} },
      publicAccess: new PublicAccessSource(),
      unavailable: 'Available when mose runs with pnpm host:docker.',
    });
    opened.push(remote);
    await remote.start();
    expect(remote.state()).toEqual({
      state: 'off',
      mode: 'serve',
      unavailable: 'Available when mose runs with pnpm host:docker.',
    });
    expect(() => remote.turnOn()).toThrow(/pnpm host:docker/);
  });

  it('refuses to share before it is on', () => {
    const { remote } = setup();
    expect(() => remote.share('serve')).toThrow(/Turn remote access on first/);
  });
});

describe('the saved remote access setting', () => {
  it('is off by default and kept across restarts with its mode', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'remote-settings-')), 'settings.json');
    const settings = new UserSettings(file);
    expect(settings.remoteAccess()).toEqual({ on: false });
    settings.setRemoteAccess({ on: true, mode: 'funnel' });
    expect(new UserSettings(file).remoteAccess()).toEqual({ on: true, mode: 'funnel' });
    settings.setRemoteAccess({ on: false, mode: 'funnel' });
    expect(new UserSettings(file).remoteAccess()).toEqual({ on: false, mode: 'funnel' });
    settings.setRemoteAccess({ on: false });
    expect(new UserSettings(file).remoteAccess()).toEqual({ on: false });
  });
});
