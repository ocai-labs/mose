import assert from 'node:assert/strict';
import net from 'node:net';
import { type BrowserSession, connectBrowser, SocketBrowserControl } from '../../src/browser/index.ts';
import { NeedsUser } from '../../src/contracts.ts';

let control = new SocketBrowserControl();
let session = await connectBrowser({ control });
const dispatcher = (current: BrowserSession) => ({
  async submit(name: string, args: Record<string, unknown>) {
    const tool = current.tools().find(item => item.name === name);
    if (!tool) throw new Error(`Unknown tool ${name}`);
    return { values: await tool.execute(args) };
  },
});
let dispatch = dispatcher(session);
const url = 'http://fixture-fake-internet:8081/form';
const pageText = async () => {
  const read = await dispatch.submit('browser.read_page', { url });
  return (read.values[0] as { text: string }).text;
};

// Concurrent console client over the existing Unix-socket path. No new listener,
// raw CDP, or host port. Verify screencast and manual takeover survive PW disconnect.
const messages: Record<string, unknown>[] = [];
const socket = net.connect('/tmp/mose-console.sock');
let buffer = '';
socket.setEncoding('utf8');
socket.on('data', chunk => {
  buffer += chunk;
  for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    const message = JSON.parse(line) as Record<string, unknown>;
    if (message.t === 'frame') {
      delete message.data;
    } // never retain screenshot bytes
    messages.push(message);
  }
});
await new Promise<void>((resolve, reject) => {
  socket.once('connect', resolve);
  socket.once('error', reject);
});
const send = (message: Record<string, unknown>) => socket.write(`${JSON.stringify(message)}\n`);
async function waitFor(predicate: (message: Record<string, unknown>) => boolean) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const result = messages.findLast(predicate);
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('Console fixture timeout');
}
send({ t: 'hello' });
try {
  await dispatch.submit('browser.navigate', { url });
  assert.match(await pageText(), /Local browser fixture/);
  const snapshot = await dispatch.submit('browser.snapshot', { url });
  const elements = (snapshot.values[0] as { elements: { id: string; role: string; name: string }[] }).elements;
  const button = elements.find(element => element.role === 'button' && element.name === 'Click fixture');
  assert.ok(button);
  await dispatch.submit('browser.click', { url, element: button.id });
  assert.match(await pageText(), /Clicked/);
  await dispatch.submit('browser.click', { url, coordinate: [80, 140] });
  await dispatch.submit('browser.type', { url, text: 'fixture via CDP' });
  assert.match(await pageText(), /Typed: fixture via CDP/);
  await dispatch.submit('browser.key', { url, text: 'Control+a' });
  await dispatch.submit('browser.type', { url, text: 'replacement via socket' });
  assert.match(await pageText(), /Typed: replacement via socket/);
  assert.doesNotMatch(await pageText(), /fixture via CDP/);
  const screenshot = await dispatch.submit('browser.screenshot', { url });
  assert.equal((screenshot.values[0] as { mediaType: string }).mediaType, 'image/png');
  await waitFor(message => message.t === 'state' && message.url === url && message.browserConnected === true);
  await waitFor(message => message.t === 'frame');
  // Revoke a real socket lease BETWEEN awaits. No stale lease can type after takeover.
  let entered!: () => void;
  let resume!: () => void;
  const enteredPromise = new Promise<void>(resolve => {
    entered = resolve;
  });
  const resumePromise = new Promise<void>(resolve => {
    resume = resolve;
  });
  const interrupted = control.run(async () => {
    await control.action(url, { kind: 'mouse', type: 'mousePressed', button: 'left', x: 80, y: 140, buttons: 1 });
    await control.action(url, { kind: 'key', type: 'keyDown', key: 'Shift' });
    entered();
    await resumePromise;
    await control.action(url, { kind: 'text', text: 'must not execute' });
  });
  // Attach rejection handling before deliberately revoking the lease.
  const rejected = assert.rejects(interrupted, NeedsUser);
  await enteredPromise;
  send({ t: 'takeover' });
  await waitFor(message => message.t === 'state' && message.controller === 'user');
  resume();
  await rejected;
  // A new agent action waits for handback, while human input wins immediately.
  let agentRead = false;
  const paused = control.run(async () => {
    agentRead = true;
  });
  const handbackRejected = assert.rejects(paused, NeedsUser);
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(agentRead, false);
  send({ t: 'input', ev: { kind: 'text', text: ' human wins' } });
  send({ t: 'release' });
  await handbackRejected;
  assert.equal(agentRead, false);
  // A new benchmark session is required after human intervention.
  await session.close();
  control.close();
  control = new SocketBrowserControl();
  session = await connectBrowser({ control });
  dispatch = dispatcher(session);
  await waitFor(
    message =>
      message.t === 'state' &&
      message.controller === 'agent' &&
      Array.isArray(message.handbacks) &&
      message.handbacks.length > 0,
  );
  assert.doesNotMatch(await pageText(), /must not execute/);
  assert.match(await pageText(), /human wins/);
  assert.match(await pageText(), /Mouse released: true; Shift released: true/);
  await assert.rejects(
    () => dispatch.submit('browser.navigate', { url: 'http://fixture-fake-internet:8081/unusual' }),
    (error: unknown) => error instanceof NeedsUser && error.reason === 'blocked',
  );
  assert.equal(session.needsUser?.reason, 'blocked');
  // No block retry: close only disconnects our CDP client. The console remains connected.
  await session.close();
  messages.length = 0;
  send({ t: 'takeover' });
  await waitFor(message => message.t === 'state' && message.controller === 'user' && message.browserConnected === true);
  send({ t: 'navigate', url });
  await waitFor(message => message.t === 'state' && message.url === url);
  send({ t: 'release' });
  console.log('BROWSER_FIXTURE_PASS: CDP flow, screenshot, block stop, console sharing/takeover, disconnect');
} finally {
  socket.destroy();
  control.close();
  await session.close();
}
