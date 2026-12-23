import { chmodSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { BrowserView } from './browser-view.ts';
import { agentInputCommand, BadMessage, inputCommand, string } from './console-input.ts';
import { agentLeaseReady, leasePageUrlMatches, replyRef } from './console-rules.ts';
import { type Controller, createInputRelease, NotInControl, TakeoverArbiter } from './takeover.ts';

// Console backend in agent-core. It opens no TCP listener: clients
// arrive through `docker compose exec agent-core node /app/attach.mjs` and this Unix socket.
// The browser side lives in browser-view.ts; this file serves the clients and runs their requests.
export const socketPath = '/tmp/mose-console.sock';
const maxLine = 64 * 1024;
const maxBacklog = 2 * 1024 * 1024;

type Json = Record<string, unknown>;
interface Client {
  id: number;
  socket: net.Socket;
  viewing: boolean;
  /** Wants video frames: the page has the browser on screen. A page that only follows state and logs does not. */
  watching: boolean;
  queue: Promise<void>;
  dropped: number;
  lease?: number;
}

class BrowserUnavailable extends Error {}
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const arbiter = new TakeoverArbiter();
let leaseOwner: Client | undefined;
const heldKeys = new Map<string, Json>();
const heldButtons = new Set<string>();
let inputDrain: Promise<unknown> = Promise.resolve();
let takeoverReady: Promise<void> = Promise.resolve();
const clients = new Set<Client>();
const logs: Json[] = [];
/** The tab the agent last acted on; kept by the tab cap even while the user views another. */
let agentTab: string | undefined;

function write(client: Client, message: Json, droppable = false) {
  if (client.socket.destroyed) return;
  if (droppable && client.socket.writableLength > maxBacklog) {
    client.dropped++;
    return;
  }
  client.socket.write(`${JSON.stringify(message)}\n`);
}
const viewers = () => [...clients].filter(client => client.viewing);
const watchers = () => viewers().filter(client => client.watching);
const view = new BrowserView({
  arbiter,
  watched: () => watchers().length > 0,
  sendFrame: frame => {
    for (const client of watchers()) write(client, frame, true);
  },
  changed: () => broadcastState(),
  log: text => log(text),
  leaseActive: () => leaseOwner !== undefined,
});
const { cdp, navigations, tabs } = view;

function state(): Json {
  return {
    t: 'state',
    controller: arbiter.controller,
    step: arbiter.step,
    browserConnected: view.connected,
    url: view.page?.url ?? '',
    title: view.page?.title ?? '',
    dialog: view.dialog ?? null,
    viewers: watchers().length,
    handbacks: arbiter.records.slice(-5),
    tabs: tabs.list(view.page?.targetId),
    textFocus: view.textFocus,
    ...view.history,
  };
}
const broadcastState = () => {
  const message = state();
  for (const client of viewers()) write(client, message);
};
function log(text: string) {
  const entry = { t: 'log', at: Date.now(), text };
  logs.push(entry);
  if (logs.length > 100) logs.shift();
  console.log(JSON.stringify(entry));
  for (const client of viewers()) write(client, entry);
}

/** The only path from either side to browser input. */
async function actuate(actor: Controller, method: string, params: Json): Promise<Json> {
  if (actor === 'user') await takeoverReady;
  arbiter.assert(actor);
  if (!view.page) throw new BrowserUnavailable('no page');
  if (actor === 'agent' && method === 'Input.dispatchKeyEvent') {
    if (params.type === 'keyUp') heldKeys.delete(String(params.key));
    else if (params.type !== 'char') heldKeys.set(String(params.key), params);
  }
  if (actor === 'agent' && method === 'Input.dispatchMouseEvent') {
    if (params.type === 'mousePressed') heldButtons.add(String(params.button));
    if (params.type === 'mouseReleased') heldButtons.delete(String(params.button));
  }
  const call = cdp.call(method, params, view.page.sessionId).catch(error => {
    throw error instanceof Error && error.message === 'browser disconnected'
      ? new BrowserUnavailable(error.message)
      : error;
  });
  if (actor === 'agent') inputDrain = Promise.allSettled([inputDrain, call]);
  return call;
}

const releaseAgentInput = () =>
  createInputRelease({
    drain: inputDrain,
    page: view.page,
    call: (method, params, sessionId) => cdp.call(method, params, sessionId),
    heldKeys,
    heldButtons,
    log,
  });

async function handle(client: Client, message: Json) {
  switch (message.t) {
    case 'lease.begin': {
      await agentLeaseReady(arbiter, takeoverReady);
      // A client that went away during the wait was already dropped; leasing to it would block every later lease.
      if (!clients.has(client)) throw new NotInControl('agent');
      if (leaseOwner && leaseOwner !== client) throw new NotInControl('agent');
      leaseOwner = client;
      client.lease = arbiter.epoch;
      arbiter.nextStep();
      // The agent's own tabs beyond the cap go before it acts; the user's tabs and the viewed one stay.
      const excess = tabs.excess([view.page?.targetId, agentTab]);
      for (const targetId of excess) await cdp.call('Target.closeTarget', { targetId }).catch(() => {});
      if (excess.length) log(`Closed ${excess.length} old tabs opened by the agent`);
      arbiter.assertLease(client.lease);
      const layout = view.page ? await cdp.call('Page.getLayoutMetrics', {}, view.page.sessionId) : {};
      arbiter.assertLease(client.lease);
      write(client, {
        t: 'lease',
        id: message.id,
        epoch: client.lease,
        viewport: layout.cssVisualViewport,
        url: view.page?.url ?? '',
      });
      return;
    }
    case 'lease.check':
    case 'lease.action': {
      if (leaseOwner !== client || client.lease === undefined || message.epoch !== client.lease)
        throw new NotInControl('agent');
      arbiter.assertLease(client.lease);
      if (message.t === 'lease.action') {
        if (!view.page) throw new BadMessage('no page');
        const command = message.command as Json;
        const history = (await cdp.call('Page.getNavigationHistory', {}, view.page.sessionId)) as {
          currentIndex: number;
          entries: { url: string }[];
        };
        arbiter.assertLease(client.lease);
        const actualUrl = history.entries[history.currentIndex]?.url;
        if (!leasePageUrlMatches(command.kind, message.url, actualUrl)) throw new BadMessage('stale page');
        view.page.url = actualUrl;
        if (command.kind === 'navigate') {
          const url = new URL(string(command.url, 2048));
          if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
            throw new BadMessage('bad URL');
          const since = navigations.mark();
          const navigation = await actuate('agent', 'Page.navigate', { url: url.href });
          if (navigation.errorText) throw new BrowserUnavailable('navigation failed');
          const deadline = Date.now() + 15_000;
          while (!navigations.done(since, typeof navigation.loaderId === 'string' ? navigation.loaderId : undefined)) {
            if (Date.now() >= deadline) throw new BrowserUnavailable('navigation timed out');
            await sleep(25);
            arbiter.assertLease(client.lease);
          }
        } else if (command.kind === 'tab_switch') {
          const targets = (await cdp.call('Target.getTargets')) as {
            targetInfos: { targetId: string; type: string; url: string }[];
          };
          arbiter.assertLease(client.lease);
          const target = targets.targetInfos.find(t => t.type === 'page' && t.url === command.url);
          if (!target) throw new BadMessage('unknown tab');
          await view.attach(target.targetId, client.lease, String(command.url));
        } else if (command.kind === 'back') {
          const history = (await actuate('agent', 'Page.getNavigationHistory', {})) as {
            currentIndex: number;
            entries: { id: number }[];
          };
          arbiter.assertLease(client.lease);
          const entry = history.entries[history.currentIndex - 1];
          if (entry) await actuate('agent', 'Page.navigateToHistoryEntry', { entryId: entry.id });
        } else {
          const [method, params] = agentInputCommand(command, [...heldKeys.keys()], [...heldButtons]);
          await actuate('agent', method, params);
        }
        arbiter.assertLease(client.lease);
        agentTab = view.page?.targetId;
      }
      write(client, { t: 'lease', id: message.id, epoch: client.lease });
      return;
    }
    case 'lease.end':
      if (leaseOwner === client) {
        leaseOwner = undefined;
        delete client.lease;
      }
      write(client, { t: 'lease', id: message.id });
      return;
    case 'hello':
      client.viewing = true;
      client.watching = message.watch !== false;
      write(client, state());
      for (const entry of logs.slice(-30)) write(client, entry);
      // A static page sends no new frames, so a new viewer starts from the last one.
      if (client.watching && view.lastFrame) write(client, view.lastFrame, true);
      await view.ensureScreencast();
      broadcastState();
      return;
    case 'watch':
      if (!client.viewing || client.watching === (message.on === true)) return;
      client.watching = message.on === true;
      if (client.watching && view.lastFrame) write(client, view.lastFrame, true);
      await view.ensureScreencast();
      broadcastState();
      return;
    case 'ping':
      write(client, { t: 'pong', id: message.id, at: message.at, coreTs: Date.now(), ...replyRef(message) });
      return;
    case 'takeover':
      if (arbiter.takeover()) {
        takeoverReady = releaseAgentInput();
        await takeoverReady;
        log(`User took control at agent step ${arbiter.step}; agent input paused`);
        broadcastState();
      }
      return;
    case 'release': {
      await takeoverReady;
      const record = arbiter.release(view.page?.url ?? '');
      if (record) {
        log(`Control returned to agent: ${record.text}`);
        broadcastState();
      }
      return;
    }
    case 'input': {
      const [method, params] = inputCommand((message.ev ?? {}) as Json);
      await actuate('user', method, params);
      return;
    }
    case 'navigate': {
      const url = new URL(string(message.url, 2048));
      if (!['http:', 'https:'].includes(url.protocol)) throw new BadMessage('only http and https');
      await actuate('user', 'Page.navigate', { url: url.href });
      return;
    }
    case 'back': {
      arbiter.assert('user');
      const history = (await actuate('user', 'Page.getNavigationHistory', {})) as {
        currentIndex: number;
        entries: { id: number }[];
      };
      const entry = history.entries[history.currentIndex - 1];
      if (entry) await actuate('user', 'Page.navigateToHistoryEntry', { entryId: entry.id });
      return;
    }
    case 'forward': {
      const history = (await actuate('user', 'Page.getNavigationHistory', {})) as {
        currentIndex: number;
        entries: { id: number }[];
      };
      const entry = history.entries[history.currentIndex + 1];
      if (entry) await actuate('user', 'Page.navigateToHistoryEntry', { entryId: entry.id });
      return;
    }
    case 'reload':
      await actuate('user', 'Page.reload', {});
      return;
    // The browser's own tab strip, for the user only: tabs are browser-level, so check control here.
    case 'tab.new': {
      await takeoverReady;
      arbiter.assert('user');
      let url = 'about:blank';
      if (message.url !== undefined) {
        const parsed = new URL(string(message.url, 2048));
        if (!['http:', 'https:'].includes(parsed.protocol)) throw new BadMessage('only http and https');
        url = parsed.href;
      }
      const { targetId } = (await cdp.call('Target.createTarget', { url })) as { targetId: string };
      tabs.created({ targetId, type: 'page', url, title: '' }, 'user');
      arbiter.assert('user');
      await view.attach(targetId);
      return;
    }
    case 'tab.switch':
    case 'tab.close': {
      await takeoverReady;
      arbiter.assert('user');
      const targetId = string(message.id, 64);
      if (!tabs.has(targetId)) throw new BadMessage('unknown tab');
      if (message.t === 'tab.switch') await view.attach(targetId);
      // Closing Chromium's last tab would quit the browser: empty it instead.
      else if (tabs.list(view.page?.targetId).length <= 1)
        await actuate('user', 'Page.navigate', { url: 'about:blank' });
      else await cdp.call('Target.closeTarget', { targetId });
      return;
    }
    case 'dialog':
      await actuate('user', 'Page.handleJavaScriptDialog', {
        accept: message.accept === true,
        ...(message.promptText === undefined ? {} : { promptText: string(message.promptText, 1024) }),
      });
      return;
    default:
      throw new BadMessage('unknown message');
  }
}

let nextClientId = 0;
function serve(socket: net.Socket) {
  const client: Client = {
    id: ++nextClientId,
    socket,
    viewing: false,
    watching: false,
    queue: Promise.resolve(),
    dropped: 0,
  };
  clients.add(client);
  let buffer = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    buffer += chunk;
    if (buffer.length > maxLine && !buffer.includes('\n')) {
      socket.destroy();
      return;
    }
    for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      let message: Json;
      try {
        message = JSON.parse(line) as Json;
      } catch {
        write(client, { t: 'error', code: 'bad-message' });
        continue;
      }
      // Per-client order matters: mousePressed must reach the page before mouseReleased.
      client.queue = client.queue
        .then(() => handle(client, message))
        .catch(error => {
          const code =
            error instanceof NotInControl ? 'not-in-control' : error instanceof BadMessage ? 'bad-message' : 'failed';
          write(client, {
            t: 'error',
            id: message.id,
            code,
            request: message.t,
            message: error instanceof Error ? error.message : String(error),
            ...replyRef(message),
          });
        });
    }
  });
  const drop = () => {
    if (leaseOwner === client) {
      leaseOwner = undefined;
      if (arbiter.controller === 'agent') takeoverReady = releaseAgentInput();
    }
    if (clients.delete(client)) {
      void view.ensureScreencast();
      broadcastState();
    }
  };
  socket.on('close', drop);
  socket.on('error', drop);
}

if (process.argv[1]?.endsWith('console.mjs')) {
  rmSync(socketPath, { force: true });
  const server = net.createServer(serve);
  server.listen(socketPath, () => {
    chmodSync(socketPath, 0o600);
    const tick = () => writeFileSync('/tmp/heartbeat', String(Date.now()));
    tick();
    setInterval(tick, 1000);
  });
  void view.loop();
  // Cheap, and only while the user holds the browser: a tap on a field shows the phone's keyboard within a moment.
  let checking = false;
  setInterval(() => {
    if (checking || (arbiter.controller !== 'user' && !view.textFocus)) return;
    checking = true;
    void view.checkTextFocus().finally(() => {
      checking = false;
    });
  }, 400);
  const stop = () => {
    server.close();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
