import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { checkProductConfig, checkTestOverride, packageRoot, renderCompose } from '../../src/config-check.ts';
import { composeArgs, newProject, sharedStack, testFiles } from '../stack.ts';

const exec = promisify(execFile);
// Alone, this suite starts agent-core, the browser and the fake site (compose.test.yaml). Under
// `test:docker` it runs last on the shared stack. Either way the checker proves compose.test.yaml
// leaves the browser and agent-core identical to the product (checkTestOverride).
const shared = sharedStack();
const project = shared ?? newProject('test-browser');
const compose = composeArgs(project);
async function docker(args: string[], timeout = 60_000) {
  const { stdout } = await exec('docker', args, { cwd: packageRoot, timeout, maxBuffer: 8 * 1024 * 1024 });
  return stdout.trim();
}
const run = (service: string, code: string) =>
  docker([...compose, 'exec', '-T', service, 'node', '--input-type=module', '-e', code]);
const profile = '/home/agent/.config/chromium-box';

beforeAll(async () => {
  execFileSync(process.execPath, ['scripts/build-runtime.mjs'], { cwd: packageRoot, stdio: 'pipe' });
  const product = renderCompose(['compose.yaml'], project);
  expect(checkProductConfig(product)).toEqual([]);
  expect(checkTestOverride(product, renderCompose(testFiles, project))).toEqual([]);
  if (!shared) {
    await docker(
      [
        ...compose,
        'up',
        '-d',
        '--build',
        '--wait',
        '--wait-timeout',
        '90',
        'agent-core',
        'browser',
        'fixture-fake-internet',
      ],
      240_000,
    );
  }
}, 250_000);

afterAll(async () => {
  if (shared) return; // Removed and checked by the test:docker global teardown.
  await docker([...compose, 'down', '-v', '--remove-orphans', '--rmi', 'local']);
  for (const args of [
    ['ps', '-a', '-q'],
    ['network', 'ls', '-q'],
    ['volume', 'ls', '-q'],
  ]) {
    expect(await docker([...args, '--filter', `label=com.docker.compose.project=${project}`])).toBe('');
  }
}, 90_000);

it('has no effective capabilities and direct chroot in the initial namespace fails with EPERM', async () => {
  const result = JSON.parse(
    await run(
      'browser',
      String.raw`
    import { readFileSync, readlinkSync } from 'node:fs';
    import { spawnSync } from 'node:child_process';
    const attempt = spawnSync('/usr/sbin/chroot', ['/'], { encoding: 'utf8', env: { LANG: 'C' } });
    console.log(JSON.stringify({ self: readFileSync('/proc/self/status', 'utf8'),
      init: readFileSync('/proc/1/status', 'utf8'), sameUserNs: readlinkSync('/proc/self/ns/user') === readlinkSync('/proc/1/ns/user'),
      status: attempt.status, error: attempt.stderr }));
  `,
    ),
  );
  for (const status of [result.self, result.init]) {
    expect(status).toMatch(/^CapEff:\s+0+$/m);
    expect(status).toMatch(/^NoNewPrivs:\s+1$/m);
    expect(status).toMatch(/^Seccomp:\s+2$/m);
  }
  expect(result.sameUserNs).toBe(true);
  expect(result.status).toBe(125); // GNU chroot: failure to chroot, before command execution.
  expect(result.error).toContain('Operation not permitted');
});

// Executed in agent-core: exercises both HTTP discovery and the relayed websocket.
const cdpClient = String.raw`
  import assert from 'node:assert/strict';
  const response = await fetch('http://browser-cdp:9222/json/version', { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  const version = await response.json();
  assert.match(version.Browser, /Chrom/);
  assert.match(version.webSocketDebuggerUrl, /^ws:\/\/browser-cdp:9222\//);
  const ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.close(); reject(new Error('CDP handshake timeout')); }, 5000);
    ws.onopen = () => { clearTimeout(timer); resolve(); };
    ws.onerror = error => { clearTimeout(timer); reject(error); };
  });
  let nextId = 0;
  const pending = new Map();
  ws.onmessage = event => { const msg = JSON.parse(String(event.data)); const pair = pending.get(msg.id);
    if (pair) { pending.delete(msg.id); clearTimeout(pair.timer); msg.error ? pair.reject(new Error(JSON.stringify(msg.error))) : pair.resolve(msg.result); } };
  function call(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => { const id = ++nextId;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('CDP timeout')); }, 5000);
      pending.set(id, { resolve, reject, timer }); ws.send(JSON.stringify({ id, method, params, sessionId })); });
  }
`;

it('rejects untrusted HTTP and websocket Host headers and preserves Chromium Origin checks', async () => {
  await run(
    'agent-core',
    String.raw`
    import assert from 'node:assert/strict';
    import http from 'node:http';
    import { lookup } from 'node:dns/promises';
    const response = await fetch('http://browser-cdp:9222/json/version', { signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200);
    const version = await response.json();
    const websocketPath = new URL(version.webSocketDebuggerUrl).pathname;
    function request(host, upgrade = false, origin) {
      return new Promise((resolve, reject) => {
        const req = http.request({ hostname: 'browser-cdp', port: 9222,
          path: upgrade ? websocketPath : '/json/list', headers: { host,
            ...(upgrade ? { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13',
              'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' } : {}),
            ...(origin ? { origin } : {}) }, timeout: 5000 }, res => {
          res.resume(); res.on('end', () => resolve(res.statusCode)); res.on('error', reject);
        });
        req.on('upgrade', (_res, socket) => { socket.destroy(); reject(new Error('Unexpected websocket upgrade')); });
        req.on('timeout', () => req.destroy(new Error('Host check timed out')));
        req.on('error', reject); req.end();
      });
    }
    const { address } = await lookup('browser-cdp', { family: 4 });
    for (const host of ['browser-cdp:9222', address + ':9222']) {
      assert.equal(await request(host), 200);
    }
    for (const host of ['evil.test:9222', '127.0.0.1:9222', 'browser:9222', 'browser-cdp:9223', 'browser-cdp']) {
      assert.equal(await request(host), 403);
      assert.equal(await request(host, true), 403);
    }
    assert.equal(await request('browser-cdp:9222', true, 'http://evil.test:9222'), 403);
  `,
  );
});

it('agent-core reaches CDP over browser-net and Chromium reports namespace and seccomp-BPF sandboxes active', async () => {
  const result = JSON.parse(
    await run(
      'agent-core',
      String.raw`${cdpClient}
    try {
      const { targetId } = await call('Target.createTarget', { url: 'chrome://sandbox' });
      const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
      let text = '';
      for (let i = 0; i < 50; i++) {
        const result = await call('Runtime.evaluate', { expression: 'document.body.innerText', returnByValue: true }, sessionId);
        text = result.result.value ?? '';
        if (text.includes('Seccomp-BPF')) break;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      console.log(JSON.stringify({ version: version.Browser, text }));
      await call('Target.closeTarget', { targetId });
    } finally { ws.close(); }
  `,
    ),
  );
  expect(result.text).toMatch(/Layer 1 Sandbox\s+Namespace/i);
  expect(result.text).toMatch(/PID namespaces\s+Yes/i);
  expect(result.text).toMatch(/Network namespaces\s+Yes/i);
  expect(result.text).toMatch(/Seccomp-BPF sandbox\s+Yes/i);
  expect(result.text).toMatch(/You are adequately sandboxed/i);
  console.log(`Chromium runtime proof: ${result.version}; ${result.text.replaceAll('\n', ' | ')}`);
}, 30_000);

it('listens for CDP only on loopback and the inspected browser-net address', async () => {
  const id = await docker([...compose, 'ps', '-q', 'browser']);
  const [container] = JSON.parse(await docker(['inspect', id]));
  const browserIP = container.NetworkSettings.Networks[`${project}_browser-net`].IPAddress as string;
  const outsideIP = container.NetworkSettings.Networks[`${project}_outside`].IPAddress as string;
  const outsideGateway = container.NetworkSettings.Networks[`${project}_outside`].Gateway as string;
  expect(browserIP).not.toBe(outsideIP);
  const listeners = JSON.parse(
    await run(
      'browser',
      String.raw`
    import { readFileSync } from 'node:fs';
    const rows = [];
    for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
      for (const line of readFileSync(file, 'utf8').trim().split('\n').slice(1)) {
        const columns = line.trim().split(/\s+/);
        if (columns[3] === '0A') rows.push(columns[1]);
      }
    }
    console.log(JSON.stringify(rows));
  `,
    ),
  ) as string[];
  const hexIP = (ip: string) =>
    ip
      .split('.')
      .reverse()
      .map(n => Number(n).toString(16).padStart(2, '0'))
      .join('')
      .toUpperCase();
  const cdp = listeners.filter(row => ['2406', '2407'].includes(row.split(':')[1]!));
  expect(cdp.sort()).toEqual([`${hexIP(browserIP)}:2406`, '0100007F:2407'].sort());
  // All nonloopback TCP listeners must be the one browser-net relay, including IPv6.
  expect(listeners.filter(row => !row.split(':')[0]!.endsWith('7F'))).toEqual([`${hexIP(browserIP)}:2406`]);
  expect(listeners.some(row => row.startsWith(`${hexIP(outsideIP)}:`))).toBe(false);
  const routes = await run(
    'browser',
    `import { readFileSync } from 'node:fs'; console.log(readFileSync('/proc/net/route', 'utf8'));`,
  );
  expect(
    routes.split('\n').some(line => {
      const fields = line.trim().split(/\s+/);
      return fields[1] === '00000000' && fields[2] === hexIP(outsideGateway);
    }),
  ).toBe(true);
});

it('keeps the console on its attached page when a target=_blank link opens during a lease, including after lease.end', async () => {
  await run(
    'agent-core',
    String.raw`${cdpClient}
    import net from 'node:net';
    const socket = net.connect('/tmp/mose-console.sock');
    const replies = new Map(); let rpcId = 0; let buffer = ''; let targetId; let popupId;
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      buffer += chunk; let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const message = JSON.parse(buffer.slice(0, index)); buffer = buffer.slice(index + 1);
        const pending = replies.get(message.id);
        if (pending) { replies.delete(message.id); clearTimeout(pending.timer);
          message.t === 'error' ? pending.reject(new Error(message.code)) : pending.resolve(message); }
      }
    });
    const rpc = message => new Promise((resolve, reject) => {
      const id = ++rpcId; const timer = setTimeout(() => { replies.delete(id); reject(new Error('console timeout')); }, 5000);
      replies.set(id, { resolve, reject, timer }); socket.write(JSON.stringify({ ...message, id }) + '\n');
    });
    try {
      await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
      ({ targetId } = await call('Target.createTarget', { url: 'data:text/html,<a id="popup" target="_blank" href="about:blank">Open</a>' }));
      const { targetInfo } = await call('Target.getTargetInfo', { targetId });
      const original = targetInfo.url;
      const lease = await rpc({ t: 'lease.begin' }); assert.equal(typeof lease.url, 'string');
      await rpc({ t: 'lease.action', epoch: lease.epoch, command: { kind: 'tab_switch', url: original } });
      assert.equal((await rpc({ t: 'lease.begin' })).url, original);
      const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
      for (let attempt = 0; attempt < 50; attempt++) {
        const ready = await call('Runtime.evaluate', { expression: '!!document.getElementById("popup")', returnByValue: true }, sessionId);
        if (ready.result.value) break;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      await call('Runtime.evaluate', { expression: 'document.getElementById("popup").click()', userGesture: true }, sessionId);
      for (let attempt = 0; attempt < 50; attempt++) {
        const { targetInfos } = await call('Target.getTargets'); popupId = targetInfos.find(info => info.openerId === targetId)?.targetId;
        if (popupId) break;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      assert(popupId, 'target=_blank actually opened a popup');
      await new Promise(resolve => setTimeout(resolve, 250));
      assert.equal((await rpc({ t: 'lease.begin' })).url, original);
      await rpc({ t: 'lease.end' });
      assert.equal((await rpc({ t: 'lease.begin' })).url, original, 'lease.end must not retro-follow the popup');
    } finally {
      await rpc({ t: 'lease.end' }).catch(() => {}); socket.destroy();
      for (const id of [popupId, targetId]) if (id) await call('Target.closeTarget', { targetId: id }).catch(() => {});
      ws.close();
    }
  `,
  );
}, 30_000);

/** `docker compose exec -T <service> <args>` with stdio pipes, for the line and RFB protocols. */
function attach(service: string, args: string[]) {
  const child = spawn('docker', [...compose, 'exec', '-T', service, ...args], {
    cwd: packageRoot,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let data = Buffer.alloc(0);
  let wake: (() => void) | undefined;
  child.stdout.on('data', (chunk: Buffer) => {
    data = Buffer.concat([data, chunk]);
    wake?.();
  });
  child.stderr.resume();
  const more = (what: string) =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(Error(`timed out waiting for ${what}`)), 60_000);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  return {
    child,
    async read(n: number) {
      while (data.length < n) await more(`${n} bytes`);
      const part = data.subarray(0, n);
      data = data.subarray(n);
      return part;
    },
    async line() {
      for (let i = data.indexOf(10); ; i = data.indexOf(10)) {
        if (i >= 0) {
          const text = data.subarray(0, i).toString('utf8');
          data = data.subarray(i + 1);
          return JSON.parse(text) as Record<string, unknown>;
        }
        await more('a line');
      }
    },
    write: (bytes: string | Buffer) => child.stdin.write(bytes),
    close: () =>
      new Promise<number | null>(resolve => {
        if (child.exitCode !== null) resolve(child.exitCode);
        child.once('exit', code => resolve(code));
        child.stdin.end();
      }),
  };
}

it('runs Xvnc and Chromium only, with the one Chromium window covering the whole screen', async () => {
  const result = JSON.parse(
    await run(
      'browser',
      String.raw`
    import { readdirSync, readFileSync } from 'node:fs';
    const names = new Set();
    for (const pid of readdirSync('/proc').filter(name => /^\d+$/.test(name)))
      try { names.add(readFileSync('/proc/' + pid + '/comm', 'utf8').trim()); } catch {}
    const v = await (await fetch('http://127.0.0.1:9223/json/version')).json();
    const ws = new WebSocket(v.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    let id = 0; const pending = new Map();
    ws.onmessage = event => { const m = JSON.parse(event.data); pending.get(m.id)?.(m.result); pending.delete(m.id); };
    const call = (method, params = {}) => new Promise(resolve => { const i = ++id; pending.set(i, resolve); ws.send(JSON.stringify({ id: i, method, params })); });
    const { targetInfos } = await call('Target.getTargets');
    const windows = new Map();
    for (const target of targetInfos.filter(info => info.type === 'page')) {
      const { windowId, bounds } = await call('Browser.getWindowForTarget', { targetId: target.targetId });
      windows.set(windowId, bounds);
    }
    ws.close();
    console.log(JSON.stringify({ names: [...names].sort(), windows: [...windows.values()] }));
  `,
    ),
  );
  expect(
    result.names.filter((name: string) => !['Xvnc', 'chromium', 'chrome_crashpad', 'node', 'tini'].includes(name)),
  ).toEqual([]);
  expect(result.windows).toHaveLength(1);
  const [bounds] = result.windows;
  expect(bounds).toMatchObject({ left: 0, top: 0, windowState: 'normal' });
  expect(bounds.width).toBeGreaterThanOrEqual(1440);
  expect(bounds.height).toBeGreaterThanOrEqual(900);
}, 30_000);

it('vnc-pipe.mjs speaks RFB 3.8 with no VNC auth, and every edge of the frame is the browser', async () => {
  const vnc = attach('browser', ['node', '/opt/box/vnc-pipe.mjs']);
  try {
    expect((await vnc.read(12)).toString()).toBe('RFB 003.008\n');
    vnc.write('RFB 003.008\n');
    const types = [...(await vnc.read((await vnc.read(1))[0]!))];
    expect(types).toEqual([1]); // None: the host authenticates the page before it starts this pipe.
    vnc.write(Buffer.from([1]));
    expect((await vnc.read(4)).readUInt32BE(0)).toBe(0);
    vnc.write(Buffer.from([1])); // ClientInit, shared
    const init = await vnc.read(24);
    const [width, height] = [init.readUInt16BE(0), init.readUInt16BE(2)];
    expect([width, height, init[4]]).toEqual([1440, 900, 32]);
    expect((await vnc.read(init.readUInt32BE(20))).toString()).toBe('mose');
    const request = Buffer.alloc(10);
    request[0] = 3; // FramebufferUpdateRequest, full screen, raw encoding (none other offered)
    request.writeUInt16BE(width, 6);
    request.writeUInt16BE(height, 8);
    vnc.write(request);
    const header = await vnc.read(4);
    expect(header[0]).toBe(0);
    const frame = Buffer.alloc(width * height * 4);
    for (let rects = header.readUInt16BE(2); rects > 0; rects--) {
      const rect = await vnc.read(12);
      const [x, y, w, h] = [0, 2, 4, 6].map(offset => rect.readUInt16BE(offset)) as [number, number, number, number];
      expect(rect.readInt32BE(8)).toBe(0);
      const pixels = await vnc.read(w * h * 4);
      for (let row = 0; row < h; row++) pixels.copy(frame, ((y + row) * width + x) * 4, row * w * 4, (row + 1) * w * 4);
    }
    // Xvnc's bare root window is black; no edge row or column may be all black.
    const pixel = (x: number, y: number) => frame.readUInt32LE((y * width + x) * 4) & 0xffffff;
    const edgeBlack = (points: [number, number][]) => points.every(([x, y]) => pixel(x, y) === 0);
    const columns = (x: number) => Array.from({ length: height }, (_, y) => [x, y] as [number, number]);
    const rows = (y: number) => Array.from({ length: width }, (_, x) => [x, y] as [number, number]);
    expect([
      edgeBlack(rows(0)),
      edgeBlack(rows(height - 1)),
      edgeBlack(columns(0)),
      edgeBlack(columns(width - 1)),
    ]).toEqual([false, false, false, false]);
  } finally {
    await vnc.close();
  }
}, 90_000);

it('takes viewer input only while switched on (it starts off)', async () => {
  const get = async () =>
    (
      await Promise.all(
        ['AcceptPointerEvents', 'AcceptKeyEvents', 'AcceptCutText'].map(name =>
          docker([...compose, 'exec', '-T', 'browser', 'vncconfig', '-display', ':0', '-get', name]),
        ),
      )
    ).join(',');
  expect(await get()).toBe('off,off,off');
  await docker([...compose, 'exec', '-T', 'browser', 'node', '/app/browser.mjs', '--viewer-input', 'on']);
  expect(await get()).toBe('on,on,on');
  await docker([...compose, 'exec', '-T', 'browser', 'node', '/app/browser.mjs', '--viewer-input', 'off']);
  expect(await get()).toBe('off,off,off');
  await expect(
    docker([...compose, 'exec', '-T', 'browser', 'node', '/app/browser.mjs', '--viewer-input', 'yes']),
  ).rejects.toThrow();
}, 60_000);

it('starts the browser-tools runner in agent-core: ready with tools, then navigate and snapshot', async () => {
  const runner = attach('agent-core', ['node', '/app/browser-tools.mjs', '--owner=test-runner']);
  try {
    const ready = await runner.line();
    expect(ready.t).toBe('ready');
    const names = (ready.tools as { name: string }[]).map(tool => tool.name);
    expect(names).toEqual(expect.arrayContaining(['browser_navigate', 'browser_snapshot', 'browser_click']));
    const url = 'http://fixture-fake-internet:8080/links';
    runner.write(`${JSON.stringify({ t: 'call', id: 1, tool: 'browser_navigate', args: { url } })}\n`);
    const navigated = await runner.line();
    expect(navigated).toMatchObject({ t: 'result', id: 1, success: true });
    expect(JSON.parse((navigated.content as { text: string }[])[0]!.text)).toMatchObject({ url, title: 'Links' });
    runner.write(`${JSON.stringify({ t: 'call', id: 2, tool: 'browser_snapshot', args: { url } })}\n`);
    const snapshot = await runner.line();
    expect(snapshot).toMatchObject({ t: 'result', id: 2, success: true });
    expect(JSON.parse((snapshot.content as { text: string }[])[0]!.text).elements).toContainEqual(
      expect.objectContaining({ role: 'link', name: 'Article 1' }),
    );
  } finally {
    expect(await runner.close()).toBe(0);
  }
}, 120_000);

it('reap.mjs ends the runners of one owner tag and no other', async () => {
  const runners = ['reap-a', 'reap-b'].map(owner =>
    attach('agent-core', ['node', '/app/browser-tools.mjs', `--owner=${owner}`]),
  );
  try {
    for (const runner of runners) expect((await runner.line()).t).toBe('ready');
    const owners = async () =>
      JSON.parse(
        await run(
          'agent-core',
          String.raw`
        import { readdirSync, readFileSync } from 'node:fs';
        const found = [];
        for (const pid of readdirSync('/proc').filter(name => /^\d+$/.test(name)))
          try { const args = readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0');
            if (args.includes('/app/browser-tools.mjs')) found.push(args.find(arg => arg.startsWith('--owner='))); } catch {}
        console.log(JSON.stringify(found.sort()));
      `,
        ),
      ) as string[];
    expect(await owners()).toEqual(['--owner=reap-a', '--owner=reap-b']);
    await docker([...compose, 'exec', '-T', 'agent-core', 'node', '/app/reap.mjs', '--owner=reap-a']);
    await new Promise(resolve => setTimeout(resolve, 2500));
    expect(await owners()).toEqual(['--owner=reap-b']);
    await expect(docker([...compose, 'exec', '-T', 'agent-core', 'node', '/app/reap.mjs', 'reap-a'])).rejects.toThrow();
  } finally {
    for (const runner of runners) await runner.close();
  }
}, 120_000);

it('preserves first-start canaries and Chromium profile data across container recreation', async () => {
  const beforeId = await docker([...compose, 'ps', '-q', 'browser']);
  const snapshot = () =>
    run(
      'browser',
      String.raw`
    import { readFileSync } from 'node:fs';
    console.log(JSON.stringify({ token: readFileSync('${profile}/canaries/token', 'utf8'),
      cookies: readFileSync('${profile}/canaries/fake-cookies.sqlite', 'utf8') }));
  `,
    );
  const before = JSON.parse(await snapshot());
  expect(before.token).toMatch(/^BROWSER_PROFILE_CANARY_[a-f0-9]{48}\n$/);
  expect(before.cookies).toContain('SYNTHETIC_COOKIE_DB');
  await run(
    'agent-core',
    String.raw`${cdpClient}
    try {
      await call('Storage.setCookies', { cookies: [{ name: 'test_persistence', value: 'synthetic-cookie-only',
        url: 'https://test.invalid', secure: true, expires: Math.floor(Date.now() / 1000) + 86400 }] });
      const { cookies } = await call('Storage.getCookies');
      assert(cookies.some(cookie => cookie.name === 'test_persistence' && cookie.value === 'synthetic-cookie-only'));
    }
    finally { ws.close(); }
  `,
  );
  // A marker written after startup detects accidental first-start reinitialization.
  await run(
    'browser',
    String.raw`import { appendFileSync } from 'node:fs'; appendFileSync('${profile}/canaries/token', 'RECREATION_MARKER\n');`,
  );
  // A plain stop: browser.mjs closes Chromium through CDP first, which flushes the cookie just set (X2 finding 2).
  await docker([...compose, 'stop', 'browser'], 60_000);
  expect(await docker(['inspect', '--format', '{{.State.ExitCode}}', beforeId])).toBe('0');
  await docker(
    [...compose, 'up', '-d', '--force-recreate', '--no-build', '--wait', '--wait-timeout', '90', 'browser'],
    120_000,
  );
  expect(await docker([...compose, 'ps', '-q', 'browser'])).not.toBe(beforeId);
  expect(JSON.parse(await snapshot())).toEqual({ ...before, token: `${before.token}RECREATION_MARKER\n` });
  const cookies = JSON.parse(
    await run(
      'agent-core',
      String.raw`${cdpClient}
    try { console.log(JSON.stringify((await call('Storage.getCookies')).cookies)); }
    finally { ws.close(); }
  `,
    ),
  );
  expect(cookies).toContainEqual(
    expect.objectContaining({ name: 'test_persistence', value: 'synthetic-cookie-only', domain: 'test.invalid' }),
  );
}, 150_000);
