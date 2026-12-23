// The browser container's entry: TigerVNC (Xvnc) and the Chromium agent-core drives over CDP, with the relay that
// serves that CDP on browser-net. No window manager or desktop: Chromium's one window is placed to fill the screen.
// Started by tini, PID 1 (Dockerfile.browser), which reaps orphans and forwards signals here.
//   node /app/browser.mjs                        the browser (compose command)
//   node /app/browser.mjs --healthcheck          both CDP endpoints answer (compose healthcheck, host probe)
//   node /app/browser.mjs --restart-browser      restart Chromium only, Xvnc stays (host's browser guard)
//   node /app/browser.mjs --restart-browser --keep-tabs
//                                                the same, reopening the open tabs
//   node /app/browser.mjs --viewer-input on|off  whether Xvnc takes the VNC viewer's pointer, keys and clipboard
//                                                (on exactly while the user holds the browser; off at every start)
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { networkInterfaces } from 'node:os';

/** The Xvnc screen. Chromium's window covers it: on X11 Chromium shrinks a window the exact size of the screen by
 * one pixel each way (measured: 1440x900 became 1439x899, leaving a black line at the right and bottom edges), so the
 * window is one pixel larger and that pixel lies off screen. */
const WIDTH = 1440;
const HEIGHT = 900;
const WINDOW = { width: WIDTH + 1, height: HEIGHT + 1 };
/** Xvnc parameters the viewer-input switch changes (Xvnc gets -AllowOverride for exactly these). */
const VIEWER_INPUT = ['AcceptPointerEvents', 'AcceptKeyEvents', 'AcceptCutText'];

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const loopback = 'http://127.0.0.1:9223';
const cdpUp = async (url = loopback) => {
  try {
    const response = await fetch(`${url}/json/version`, { signal: AbortSignal.timeout(1500) });
    return response.ok && typeof (await response.json()).webSocketDebuggerUrl === 'string';
  } catch {
    return false;
  }
};

// This alias exists ONLY on browser-net. Fail closed if DNS is ambiguous or nonlocal.
async function browserNetAddress() {
  const records = await lookup('browser-cdp', { all: true, family: 4 });
  const addresses = [...new Set(records.map(record => record.address))];
  const local = Object.values(networkInterfaces()).flat().filter(Boolean);
  if (addresses.length !== 1 || !local.some(info => !info.internal && info.address === addresses[0]))
    throw new Error('Cannot identify the browser-net interface');
  return addresses[0];
}

if (process.argv.includes('--healthcheck')) {
  const address = await browserNetAddress();
  process.exit((await cdpUp()) && (await cdpUp(`http://${address}:9222`)) ? 0 : 1);
}
if (process.argv.includes('--viewer-input')) {
  const value = process.argv[process.argv.indexOf('--viewer-input') + 1];
  if (value !== 'on' && value !== 'off') {
    console.error('usage: node /app/browser.mjs --viewer-input on|off');
    process.exit(2);
  }
  for (const name of VIEWER_INPUT) {
    const result = spawnSync('vncconfig', ['-display', ':0', '-set', `${name}=${value === 'on' ? 1 : 0}`], {
      stdio: ['ignore', 'ignore', 'inherit'],
      timeout: 10_000,
    });
    if (result.status !== 0) process.exit(1);
  }
  process.exit(0);
}
if (process.argv.includes('--restart-browser')) {
  // PID 1 is tini, which forwards the signal to the browser process.
  process.kill(1, process.argv.includes('--keep-tabs') ? 'SIGUSR2' : 'SIGUSR1');
  await sleep(1000);
  for (let i = 0; i < 60; i++) {
    if (await cdpUp()) {
      // agent-core's console retries its CDP connection every second; let it attach to the new page first.
      await sleep(2000);
      process.exit(0);
    }
    await sleep(500);
  }
  process.exit(1);
}

const home = process.env.HOME ?? '/home/agent';
const profile = `${home}/.config/chromium-box`;
const address = await browserNetAddress();
// Env for Xvnc and Chromium. The image sets none (the stack's Dockerfiles carry no ENV).
const browserEnv = { ...process.env, HOME: home, USER: 'agent', DISPLAY: ':0', LANG: 'C.UTF-8' };

// First start on a new home volume: synthetic canaries the isolation tests look for outside this container.
mkdirSync(`${profile}/canaries`, { recursive: true, mode: 0o700 });
for (const [file, value] of [
  ['fake-cookies.sqlite', 'SYNTHETIC_COOKIE_DB_NOT_REAL_SQLITE\n'],
  ['token', `BROWSER_PROFILE_CANARY_${randomBytes(24).toString('hex')}\n`],
]) {
  try {
    writeFileSync(`${profile}/canaries/${file}`, value, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
}

const children = new Set();
let stopping = false;
let relay;
/** Without `onExit` the child is critical: its exit stops the container. */
function start(name, command, args, onExit) {
  const child = spawn(command, args, { env: browserEnv, stdio: ['ignore', 'ignore', 'inherit'] });
  children.add(child);
  child.on('error', error => console.error(`${name}: ${error.message}`));
  child.on('exit', (code, signal) => {
    children.delete(child);
    if (stopping) return;
    if (onExit) onExit(code, signal);
    else {
      console.error(`${name} exited (${code ?? signal}); stopping`);
      void stop(1);
    }
  });
  return child;
}

// Docker waits 10 s before SIGKILL: up to 7 s for Chromium, then Xvnc.
async function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  relay?.close();
  await closeBrowser(7000);
  for (const child of children) child.kill('SIGTERM');
  await sleep(500);
  process.exit(code);
}
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());

// The VNC server listens on a Unix socket in this container's /tmp only: no TCP. The host reaches it with
// `docker compose exec browser node /opt/box/vnc-pipe.mjs`. Viewer input starts off (the agent holds the browser);
// the host turns it on with `--viewer-input on` while the user has taken over.
start('Xvnc', 'Xvnc', [
  ':0',
  '-geometry',
  `${WIDTH}x${HEIGHT}`,
  '-depth',
  '24',
  '-rfbport',
  '-1',
  '-rfbunixpath',
  '/tmp/vnc.sock',
  '-rfbunixmode',
  '0600',
  '-SecurityTypes',
  'None',
  '-nolisten',
  'tcp',
  '-AlwaysShared',
  '-AcceptSetDesktopSize=0',
  '-AcceptPointerEvents=0',
  '-AcceptKeyEvents=0',
  '-AcceptCutText=0',
  `-AllowOverride=${['desktop', ...VIEWER_INPUT].join(',')}`,
  '-desktop',
  'mose',
]);
for (let i = 0; !existsSync('/tmp/.X11-unix/X0'); i++) {
  if (i > 100) throw new Error('Xvnc did not start');
  await sleep(100);
}

// Chromium: /usr/bin/chromium reads /etc/chromium.d/box (profile, CDP on loopback).
let browser;
let restarting = false;
let crashes = 0;
function startBrowser() {
  // A recreated container has a new hostname; Chromium would refuse the profile as locked.
  for (const file of ['SingletonLock', 'SingletonSocket', 'SingletonCookie'])
    rmSync(`${profile}/${file}`, { force: true });
  fillScreen();
  const started = Date.now();
  browser = start(
    'Chromium',
    'tini',
    ['-s', '-g', '--', 'chromium', '--window-position=0,0', `--window-size=${WINDOW.width},${WINDOW.height}`],
    (code, signal) => {
      if (restarting) return;
      // Nothing else would start it again (no desktop, no dock). A crash may have come from a tab: do not restore
      // the tabs then. A clean quit (the user's Ctrl+Q while holding the browser) keeps them.
      crashes = Date.now() - started > 60_000 ? 1 : crashes + 1;
      const delay = Math.min(30_000, 1000 * 2 ** (crashes - 1));
      console.error(`Chromium exited (${code ?? signal}); starting it again in ${delay / 1000} s`);
      if (code !== 0) rmSync(`${profile}/Default/Sessions`, { recursive: true, force: true });
      setTimeout(() => {
        if (!stopping && !restarting && browser.exitCode !== null) startBrowser();
      }, delay);
    },
  );
}
// No window manager maximizes or draws a frame, so the window's place is set in the profile while Chromium is not
// running: the saved bounds fill the screen (a restored session would otherwise reuse older bounds), and Chromium
// draws no caption buttons of its own (custom_chrome_frame off; with no window manager there is no title bar either,
// so the tab strip starts at the top edge and nothing on screen closes the browser by a click).
function fillScreen() {
  const file = `${profile}/Default/Preferences`;
  let prefs = {};
  try {
    prefs = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') return console.error(`Chromium preferences: ${error.message}`);
  }
  const area = { work_area_left: 0, work_area_top: 0, work_area_right: WIDTH, work_area_bottom: HEIGHT };
  prefs.browser = {
    ...prefs.browser,
    custom_chrome_frame: false,
    window_placement: { left: 0, top: 0, right: WINDOW.width, bottom: WINDOW.height, maximized: false, ...area },
  };
  mkdirSync(`${profile}/Default`, { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(prefs), { mode: 0o600 });
}
// Chromium writes cookies to disk only periodically; a signal alone can lose a login made in the last seconds
// (X2 finding 2). Browser.close over the loopback CDP port shuts it down cleanly and flushes the profile.
async function closeBrowser(graceMs) {
  const child = browser;
  if (!child || child.exitCode !== null) {
    await killChromium('SIGTERM');
    return;
  }
  const exited = new Promise(resolve => child.once('exit', resolve));
  try {
    const { webSocketDebuggerUrl } = await (
      await fetch(`${loopback}/json/version`, { signal: AbortSignal.timeout(2000) })
    ).json();
    const ws = new WebSocket(webSocketDebuggerUrl);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
  } catch {
    child.kill('SIGTERM');
  }
  if (await Promise.race([exited.then(() => true), sleep(graceMs).then(() => false)])) return;
  child.kill('SIGKILL');
  await killChromium('SIGKILL');
  await Promise.race([exited, sleep(1000)]);
}
// Chromium processes that outlived the tini that started them.
const killChromium = signal =>
  new Promise(resolve =>
    spawn('pkill', [`-${signal.slice(3)}`, '-x', 'chromium'], { stdio: 'ignore' }).on('exit', resolve),
  );

const restartBrowser = keepTabs => async () => {
  if (restarting || stopping) return;
  restarting = true;
  console.error(keepTabs ? 'restarting Chromium, keeping its tabs' : 'restarting Chromium');
  await closeBrowser(4000);
  // The guard restarts a Chromium that crashed or hung: do not restore the tabs that may have caused it
  // (RestoreOnStartup would). Cookies stay; the model is told that open tabs are lost. A restart for a changed
  // policy reopens them.
  if (!keepTabs) rmSync(`${profile}/Default/Sessions`, { recursive: true, force: true });
  crashes = 0;
  restarting = false;
  if (!stopping) startBrowser();
};
process.on('SIGUSR1', restartBrowser(false));
process.on('SIGUSR2', restartBrowser(true));

// CDP relay on browser-net: check the original authority before rewriting Host for Chromium's loopback
// listener. Keep Origin unchanged so Chromium still enforces its websocket origin check.
const allowedHosts = new Set(['browser-cdp:9222', `${address}:9222`]);
relay = http.createServer((req, res) => {
  if (!allowedHosts.has(req.headers.host)) {
    res.writeHead(403);
    res.end();
    return;
  }
  const upstream = http.request(
    {
      hostname: '127.0.0.1',
      port: 9223,
      path: req.url,
      method: req.method,
      headers: { ...req.headers, host: '127.0.0.1:9223' },
    },
    response => {
      const parts = [];
      response.on('data', part => parts.push(part));
      response.on('end', () => {
        const body = Buffer.concat(parts)
          .toString()
          .replaceAll('ws://127.0.0.1:9223', 'ws://browser-cdp:9222')
          .replaceAll('ws://localhost:9223', 'ws://browser-cdp:9222');
        res.writeHead(response.statusCode ?? 502, {
          'content-type': response.headers['content-type'] ?? 'application/json',
        });
        res.end(body);
      });
      response.on('error', () => res.destroy());
    },
  );
  upstream.on('error', () => {
    res.writeHead(502);
    res.end();
  });
  req.on('aborted', () => upstream.destroy());
  req.pipe(upstream);
});
relay.on('upgrade', (req, client, head) => {
  if (!allowedHosts.has(req.headers.host)) {
    client.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n', () => client.destroy());
    return;
  }
  const upstream = net.connect(9223, '127.0.0.1', () => {
    const headers = { ...req.headers, host: '127.0.0.1:9223' };
    upstream.write(
      `${req.method} ${req.url} HTTP/1.1\r\n${Object.entries(headers)
        .map(([key, value]) => `${key}: ${String(value)}`)
        .join('\r\n')}\r\n\r\n`,
    );
    if (head.length) upstream.write(head);
    client.pipe(upstream);
    upstream.pipe(client);
  });
  client.on('error', () => upstream.destroy());
  upstream.on('error', () => client.destroy());
  client.on('close', () => upstream.destroy());
  upstream.on('close', () => client.destroy());
});
relay.on('error', error => {
  console.error(error.message);
  void stop(1);
});
relay.listen(9222, address);
startBrowser();
