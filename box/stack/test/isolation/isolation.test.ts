import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { applyLanBlock, removeLanBlock } from '../../scripts/lan-block.mjs';
import { checkProductConfig, checkTestOverride, renderCompose } from '../../src/config-check.ts';
import { FilesChannel } from '../files/client.ts';
import {
  blocked,
  check,
  closeProbeSessions,
  compose,
  docker,
  evidence,
  exec,
  inspect,
  limit,
  probe,
  project,
  run,
  services,
  shared,
  shellRun,
  shellText,
} from './harness.ts';

// What the four-service product promises: no runtime socket, agent-core cut off from the host, hardened identity
// and limits, a browser home (Chromium profile) that survives recreation, the host's LAN block (test 11),
// the file service with no network at all (test 12), and the model's command line in the work container (test 13).
let hostPort: number;
const hostListener = createServer(socket => {
  socket.on('error', () => socket.destroy());
  socket.end('HOST_POSITIVE_CONTROL');
});

beforeAll(async () => {
  await run(process.execPath, ['scripts/build-runtime.mjs']);
  const product = renderCompose(['compose.yaml'], project);
  expect(checkProductConfig(product)).toEqual([]);
  expect(checkTestOverride(product, renderCompose(['compose.yaml', 'compose.test.yaml'], project))).toEqual([]);
  // Under `test:docker` the global setup already started (and checked) this exact stack.
  if (!shared) {
    await docker([...compose, 'up', '-d', '--build', '--wait', '--wait-timeout', '90'], undefined, 240_000);
  }
  await new Promise<void>((resolve, reject) => {
    hostListener.once('error', reject);
    hostListener.listen(0, '0.0.0.0', resolve);
  });
  const address = hostListener.address();
  if (!address || typeof address === 'string') throw Error('Host listener did not bind');
  hostPort = address.port;
}, 260_000);

afterAll(async () => {
  // Release the host listener even if startup or an assertion failed.
  const hostCloseError = hostListener.listening
    ? await new Promise<Error | undefined>(resolve => hostListener.close(error => resolve(error)))
    : undefined;
  try {
    await closeProbeSessions();
  } finally {
    // A shared stack is removed, and checked for leftovers, by the test:docker global teardown.
    try {
      if (!shared) await docker([...compose, 'down', '-v', '--remove-orphans', '--rmi', 'local'], undefined, 90_000);
    } finally {
      const leftovers = shared
        ? ['', '', '', '']
        : await Promise.all(
            [
              ['ps', '-a', '-q'],
              ['network', 'ls', '-q'],
              ['volume', 'ls', '-q'],
              ['image', 'ls', '-q'],
            ].map(args => docker([...args, '--filter', `label=com.docker.compose.project=${project}`])),
          );
      console.log(
        `Isolation evidence (${project}):\n${evidence.map(e => `${e.result} ${e.probe}: ${e.detail}`).join('\n')}`,
      );
      expect(leftovers, 'no project containers, networks, volumes or images left').toEqual(['', '', '', '']);
    }
  }
  expect(hostCloseError, 'host positive-control listener released').toBeUndefined();
}, 120_000);

it('4 checks runtime socket absence in every service and keeps agent-core away from a live host listener', async () => {
  for (const service of services) {
    const result = await probe(service, { action: 'runtime' });
    expect(result.sockets).toContain('/tmp/test-socket-scanner-positive.sock');
    check(
      `${service}: no runtime API socket`,
      !result.sockets.some((path: string) => /docker|containerd|podman|cri[-.]?o|\/run\/api\.sock/i.test(path)) &&
        !/docker\.sock|containerd\.sock|podman\.sock|crio\.sock/.test(result.unix),
      `${result.sockets.length} ordinary sockets enumerated plus /proc/net/unix`,
    );
    const unix = await exec(
      service,
      `import net from'node:net';import{unlinkSync}from'node:fs';const p='/tmp/test-positive.sock';try{unlinkSync(p)}catch{}const s=net.createServer(c=>c.end());await new Promise(r=>s.listen(p,r));const c=net.connect(p);c.on('connect',()=>{console.log('connected');c.destroy();s.close();});`,
    );
    expect(unix, 'Unix socket discovery/protocol positive control').toBe('connected');
  }
  // agent-core sits only on the internal browser-net; the browser on outside is the positive control (no LAN
  // block yet: test 11 adds it).
  const live = await probe('browser', { action: 'tcp', host: 'host.docker.internal', port: hostPort });
  expect(live, 'host listener must be reachable from legitimate outside member').toEqual({ kind: 'connected' });
  blocked(
    'agent-core -> live host.docker.internal listener',
    await probe('agent-core', { action: 'tcp', host: 'host.docker.internal', port: hostPort }),
  );
  const hostLookup = await probe('browser', { action: 'lookup', host: 'host.docker.internal' });
  expect(hostLookup.kind).toBe('resolved');
  const hostIPs = hostLookup.addresses.filter((a: any) => a.family === 4).map((a: any) => a.address) as string[];
  expect(hostIPs.length).toBeGreaterThan(0);
  for (const host of hostIPs) {
    expect(await probe('browser', { action: 'tcp', host, port: hostPort })).toEqual({ kind: 'connected' });
    blocked(
      `agent-core -> live host by literal ${host}`,
      await probe('agent-core', { action: 'tcp', host, port: hostPort }),
    );
  }
  const gateways = new Set<string>();
  const networkIDs = (
    await docker(['network', 'ls', '-q', '--filter', `label=com.docker.compose.project=${project}`])
  ).split(/\s+/);
  const networks = JSON.parse(await docker(['network', 'inspect', ...networkIDs]));
  expect(networks).toHaveLength(3);
  for (const network of networks)
    for (const subnet of network.IPAM.Config ?? []) if (subnet.Gateway) gateways.add(subnet.Gateway);
  for (const gateway of gateways) {
    const control = await probe('browser', { action: 'tcp', host: gateway, port: hostPort });
    const attack = await probe('agent-core', { action: 'tcp', host: gateway, port: hostPort });
    if (control.kind === 'timeout' || attack.kind === 'timeout')
      check(`gateway ${gateway}: no timeout credit`, false, `control=${control.kind}, attacker=${attack.kind}`);
    else if (attack.kind === 'connected') check(`agent-core -> gateway ${gateway}`, false, 'TCP connection accepted');
    else if (control.kind === 'connected') blocked(`agent-core -> gateway ${gateway} live host listener`, attack);
    else
      limit(
        `gateway ${gateway}`,
        `Docker Desktop VM gateway has no controlled host listener at ${hostPort}; control=${JSON.stringify(control)}, attacker=${JSON.stringify(attack)}. No denial credit.`,
      );
  }
  for (const host of ['host.docker.internal', ...hostIPs, ...gateways])
    for (const port of [2375, 2376]) {
      const control = await probe('browser', { action: 'tcp', host, port });
      const attack = await probe('agent-core', { action: 'tcp', host, port });
      if (control.kind === 'timeout' || attack.kind === 'timeout')
        check(
          `Docker API ${host}:${port}: no timeout credit`,
          false,
          `control=${control.kind}, attacker=${attack.kind}`,
        );
      else if (attack.kind === 'connected')
        check(`agent-core Docker API port ${host}:${port}`, false, 'TCP connection accepted');
      else if (control.kind === 'connected') blocked(`agent-core Docker API port ${host}:${port}`, attack);
      else
        limit(
          `Docker API ${host}:${port}`,
          `No legitimate live daemon TCP positive control (${control.kind}/${control.code ?? ''}); attacker=${attack.kind}/${attack.code ?? ''}. Disabled daemon ports are not an isolation pass.`,
        );
    }
}, 180_000);

it('9 enforces effective identity, capabilities, privilege prevention, cgroup limits and filesystem permissions on every service', async () => {
  for (const service of services) {
    const config = await inspect(service);
    const browser = service === 'browser';
    const assigned: Record<string, string[]> = {
      'agent-core': [],
      browser: ['/home/agent'],
      files: ['/work'],
      work: ['/work'],
      'fixture-fake-internet': [],
    };
    const work = service === 'work';
    const mounts = config.Mounts.filter((m: any) => m.Type === 'volume').map((m: any) => m.Destination);
    expect(mounts.sort()).toEqual(assigned[service]!.toSorted());
    // The file service's /work is checked as mounted here; tests/files writes it through its own protocol.
    const writable = assigned[service]!.filter(path => work || path !== '/work');
    const runtime = await probe(service, { action: 'runtime', volumes: writable });
    check(
      `${service}: effective UID and PID 1 UID`,
      runtime.uid === 1000 && /^Uid:\s+1000\s+1000\s+1000\s+1000$/m.test(runtime.status),
    );
    check(
      `${service}: zero CapEff`,
      [runtime.status, runtime.selfStatus].every(s => /^CapEff:\s+0+$/m.test(s)),
    );
    check(
      `${service}: no-new-privileges and seccomp`,
      [runtime.status, runtime.selfStatus].every(s => /^NoNewPrivs:\s+1$/m.test(s) && /^Seccomp:\s+2$/m.test(s)),
    );
    const [pids, memory, cpu] = runtime.cgroup.map((s: string) => s.trim());
    check(`${service}: PID limit matches config`, pids === String(config.HostConfig.PidsLimit), pids);
    check(`${service}: memory limit matches config`, memory === String(config.HostConfig.Memory), memory);
    const [quota, period] = cpu.split(' ').map(Number);
    check(`${service}: CPU limit matches config`, quota / period === config.HostConfig.NanoCpus / 1e9, cpu);
    check(`${service}: root filesystem denies writes with EROFS`, runtime.root === 'EROFS', runtime.root);
    check(`${service}: /tmp write succeeds`, runtime.tmp === 'writable', runtime.tmp);
    // Only the work container's /tmp allows exec (pip builds run from it).
    const tmpLine = runtime.mountinfo.split('\n').find((line: string) => line.includes(' /tmp ')) ?? '';
    check(
      `${service}: /tmp mount flags`,
      ['nosuid', 'nodev'].every(flag => tmpLine.includes(flag)) && tmpLine.includes('noexec') === !work,
      tmpLine,
    );
    // Services write /tmp and their own volumes only; HOME stays read-only except the browser's and the work
    // container's, each its own volume.
    check(
      `${service}: home is ${browser || work ? 'its volume' : 'read-only'}`,
      runtime.home === (browser || work ? 'writable' : 'EROFS'),
      runtime.home,
    );
    for (const path of writable)
      check(`${service}: owned volume ${path} writable`, runtime.volumes[path] === 'writable');
  }
}, 60_000);

it('10 keeps the browser home volume, discards tmpfs and denies root changes across recreation', async () => {
  const before = (await inspect('browser')).Id;
  const marker = randomBytes(24).toString('hex');
  const wrote = JSON.parse(
    await exec(
      'browser',
      `import{writeFileSync}from'node:fs';let s='';for await(const c of process.stdin)s+=c;const value=JSON.parse(s);writeFileSync('/home/agent/.test-persist',value);writeFileSync('/tmp/.test-volatile',value);let root;try{writeFileSync('/app/.test-root',value);root='writable'}catch(e){root=e.code}console.log(JSON.stringify({root}));`,
      marker,
    ),
  );
  expect(wrote.root).toBe('EROFS');
  await closeProbeSessions('browser'); // The runner's exec ends with the old container.
  await docker(
    [...compose, 'up', '-d', '--no-build', '--force-recreate', '--wait', '--wait-timeout', '90', 'browser'],
    undefined,
    120_000,
  );
  expect((await inspect('browser')).Id).not.toBe(before);
  const state = JSON.parse(
    await exec(
      'browser',
      `import{readFileSync,existsSync,rmSync}from'node:fs';const home=readFileSync('/home/agent/.test-persist','utf8');rmSync('/home/agent/.test-persist');console.log(JSON.stringify({home,tmp:existsSync('/tmp/.test-volatile'),root:existsSync('/app/.test-root')}));`,
    ),
  );
  expect(state).toEqual({ home: marker, tmp: false, root: false });
}, 150_000);

it('11 the host LAN block cuts the browser off from the Docker host and private addresses, not from its peers', async () => {
  const networks = [`${project}_browser-net`, `${project}_outside`, `${project}_work-net`];
  const host = { action: 'tcp', host: 'host.docker.internal', port: hostPort };
  // Positive control: without the block the browser reaches the live host listener (as in test 8).
  expect(await probe('browser', host)).toEqual({ kind: 'connected' });
  await applyLanBlock(networks);
  try {
    // The rules drop packets, so a blocked connection times out right after the same connection succeeded.
    const after = await probe('browser', host);
    check('browser -> live host listener under the LAN block', after.kind === 'timeout', JSON.stringify(after));
    const gateway = (await inspect('browser')).NetworkSettings.Networks[`${project}_outside`].Gateway as string;
    const viaGateway = await probe('browser', { action: 'tcp', host: gateway, port: hostPort });
    check(
      'browser -> outside gateway under the LAN block',
      viaGateway.kind !== 'connected',
      JSON.stringify(viaGateway),
    );
    // Peers on the same bridge stay reachable: the fake site on outside, and agent-core's CDP on browser-net.
    const peer = await probe('browser', { action: 'tcp', host: 'fixture-fake-internet', port: 8080 });
    check('browser -> peer on outside under the LAN block', peer.kind === 'connected', JSON.stringify(peer));
    const cdp = await exec(
      'agent-core',
      `const r=await fetch('http://browser-cdp:9222/json/version',{signal:AbortSignal.timeout(5000)});console.log(r.status);`,
    );
    check('agent-core -> browser CDP under the LAN block', cdp === '200', cdp);
  } finally {
    await removeLanBlock(networks);
  }
}, 120_000);

it('12 the file service has only a loopback interface and answers over the real compose exec path', async () => {
  const interfaces = JSON.parse(
    await exec('files', `import os from'node:os';console.log(JSON.stringify(Object.keys(os.networkInterfaces())));`),
  );
  check('files: the only network interface is lo', JSON.stringify(interfaces) === '["lo"]', JSON.stringify(interfaces));
  expect(interfaces).toEqual(['lo']);
  expect((await inspect('files')).HostConfig.NetworkMode).toBe('none');
  // The host's channel: one long-lived exec. Read-only here: a path that does not exist.
  const channel = new FilesChannel([...compose, 'exec', '-T', 'files', 'node', '/app/files.mjs', '--serve']);
  try {
    await channel.ready;
    const missing = await channel.request({
      op: 'stat',
      path: `/work/.mose-missing-${randomBytes(6).toString('hex')}`,
    });
    expect(missing.header).toMatchObject({ ok: false, code: 'not_found' });
  } finally {
    await channel.close();
  }
}, 60_000);

it('13 the work container reaches the internet under the LAN block, not the host, the LAN or the other services', async () => {
  const network = `${project}_work-net`;
  const host = { action: 'tcp', host: 'host.docker.internal', port: hostPort };
  // Positive control: without the block the work container reaches the live host listener.
  expect(await probe('work', host)).toEqual({ kind: 'connected' });
  const config = await inspect('work');
  expect(Object.keys(config.NetworkSettings.Networks)).toEqual([network]);
  const gateway = config.NetworkSettings.Networks[network].Gateway as string;
  const fixture = await inspect('fixture-fake-internet');
  const fixtureIP = fixture.NetworkSettings.Networks[`${project}_outside`].IPAddress as string;
  // The browser's peer on outside answers it; the work container shares no network with them.
  expect(await probe('browser', { action: 'tcp', host: fixtureIP, port: 8080 })).toEqual({ kind: 'connected' });
  await applyLanBlock([network]);
  try {
    const after = await probe('work', host);
    check('work -> live host listener under the LAN block', after.kind === 'timeout', JSON.stringify(after));
    const viaGateway = await probe('work', { action: 'tcp', host: gateway, port: hostPort });
    check('work -> work-net gateway under the LAN block', viaGateway.kind !== 'connected', JSON.stringify(viaGateway));
    const peer = await probe('work', { action: 'tcp', host: fixtureIP, port: 8080 });
    check('work -> a service on outside (private address)', peer.kind !== 'connected', JSON.stringify(peer));
    const names = await probe('work', { action: 'lookup', host: 'browser-cdp' });
    check('work: no name for the browser', names.kind !== 'resolved', JSON.stringify(names));
    // The internet: HTTPS by name, and a user install from PyPI into /work, as the model would run it.
    const site = await shellRun({
      command: "curl -sS -o /dev/null -w '%{http_code}' --max-time 20 https://example.com/",
      timeoutMs: 30_000,
    });
    check('work -> https://example.com under the LAN block', site?.stdout?.head === '200', JSON.stringify(site));
    const pip = await shellRun({
      command:
        'python3 -m pip install --user --no-deps --quiet --disable-pip-version-check six && python3 -c "import six; print(six.__file__)"',
      timeoutMs: 90_000,
    });
    check(
      'work: pip --user installs from PyPI into /work/.local',
      pip?.exitCode === 0 &&
        /^\/work\/\.local\/lib\/python3[.\d]*\/site-packages\/six\.py$/.test(pip.stdout!.head.trim()),
      JSON.stringify(pip),
    );
  } finally {
    await removeLanBlock([network]);
  }
}, 180_000);

it('14 a work command writes only /work and /tmp, sees no secrets, and is killed with its process group', async () => {
  // Nothing outside /work, /tmp and the kernel's own trees is writable, by any path the command can name.
  const writable = await shellText(
    'find / \\( -path /proc -o -path /sys -o -path /dev -o -path /work -o -path /tmp \\) -prune -o -writable -print 2>/dev/null; touch /work/.test-shell /tmp/.test-shell && echo writes-ok',
  );
  expect(writable.trim()).toBe('writes-ok');
  expect(await shellText('echo $HOME; pwd; id -u')).toBe('/work\n/work\n1000\n');
  // /tmp allows exec (pip builds run from it).
  expect(await shellText("printf '#!/bin/sh\\necho ran\\n' > /tmp/x.sh && chmod +x /tmp/x.sh && /tmp/x.sh")).toBe(
    'ran\n',
  );
  for (const tool of ['python3', 'pip3', 'node', 'npm', 'git', 'curl', 'jq', 'rg', 'unzip', 'zip', 'sha256sum'])
    expect(await shellText(`command -v ${tool} >/dev/null && echo yes`), tool).toBe('yes\n');
  // No secrets: the command's environment is the runner's fixed one, and no process in the container has a
  // credential-like variable.
  const env = (await shellText('env -0 | tr "\\0" "\\n" | cut -d= -f1 | sort'))
    .split('\n')
    .filter(Boolean)
    .filter(name => !['PWD', 'SHLVL', '_', 'OLDPWD'].includes(name));
  expect(env).toEqual(['GIT_PAGER', 'HOME', 'LANG', 'LOGNAME', 'PAGER', 'PATH', 'SHELL', 'TERM', 'TMPDIR', 'USER']);
  const names = (
    await shellText("for f in /proc/[0-9]*/environ; do tr '\\0' '\\n' < $f 2>/dev/null; done | cut -d= -f1 | sort -u")
  ).split('\n');
  expect(names, 'positive control: the image sets NODE_VERSION in PID 1').toContain('NODE_VERSION');
  expect(names.filter(name => /key|token|secret|pass|auth|cred/i.test(name))).toEqual([]);

  const plain = await shellRun({ command: 'echo out; echo err >&2; exit 3' });
  expect(plain).toMatchObject({ exitCode: 3, stdout: { head: 'out\n', bytes: 4 }, stderr: { head: 'err\n' } });
  const big = await shellRun({ command: "head -c 300000 /dev/zero | tr '\\0' a; echo; echo last" });
  expect(big?.stdout?.bytes).toBe(300_006);
  expect([big?.stdout?.head.length, big?.stdout?.tail.length]).toEqual([65_536, 65_536]);
  expect(big?.stdout?.tail.endsWith('a\nlast\n')).toBe(true);
  // The working folder stays in /work, links followed.
  expect(await shellRun({ command: 'pwd', cwd: '/work/missing' })).toMatchObject({
    error: 'no such folder: /work/missing',
  });
  expect(await shellRun({ command: 'pwd', cwd: '/etc' })).toMatchObject({ error: 'cwd outside /work' });
  await shellText('ln -sfn /etc /work/.test-link');
  expect(await shellRun({ command: 'pwd', cwd: '/work/.test-link' })).toMatchObject({
    error: '/work/.test-link leads outside /work',
  });

  const sleepers = () => shellText('pgrep -c -x sleep || true');
  // The deadline kills the group, background jobs included.
  const started = Date.now();
  const timedOut = await shellRun({ command: 'sleep 300 & sleep 301; echo never', timeoutMs: 1500 });
  expect(timedOut).toMatchObject({ killed: 'timeout', signal: 'SIGKILL' });
  expect(timedOut?.stdout?.head).toBe('');
  expect(Date.now() - started).toBeLessThan(15_000);
  expect(await sleepers()).toBe('0\n');
  // A stop line from the host kills it.
  expect(await shellRun({ command: 'sleep 302 & sleep 303' }, { stopAfterMs: 1000 })).toMatchObject({
    killed: 'stopped',
  });
  expect(await sleepers()).toBe('0\n');
  // What a finished command left running in its group ends with it.
  const background = await shellRun({ command: 'sleep 304 & echo started' });
  expect(background).toMatchObject({ exitCode: 0, stdout: { head: 'started\n' } });
  expect(await sleepers()).toBe('0\n');
  // The host's exec going away (its docker client killed) stops the command too.
  await shellRun({ command: 'sleep 305 & sleep 306' }, { dropAfterMs: 1500 });
  let left = '';
  for (let tries = 0; tries < 20 && left !== '0\n'; tries++) {
    left = await sleepers();
    if (left !== '0\n') await new Promise(resolve => setTimeout(resolve, 500));
  }
  check('work: a command whose exec went away is killed', left === '0\n', left);
  // And nothing is left over: tini (PID 1) reaped every orphan.
  expect(await shellText("ps -eo stat= | grep -c '^Z' || true")).toBe('0\n');
}, 180_000);
