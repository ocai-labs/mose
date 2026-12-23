// The browser's state from agent-core's console (the takeover lock's state lines): whether it is connected, its page,
// a JavaScript dialog waiting there and a focused text field; the pages get it as browser.state, after welcome and on
// every change, and the user's answer to the dialog goes back to the console.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHost, type Host } from '../../src/app.ts';
import { type BrowserState, browserState, OFF_STATE, TakeoverLock } from '../../src/browser/takeover.ts';
import { fakeProcess, fakeRunner, fakeVncPipe } from './helpers/fake-box.ts';
import { config, listen, page, signUp } from './helpers/host-page.ts';
import { until } from './helpers/scripted-model.ts';

/** A console whose state lines the test writes, recording what the host sends it. */
function scriptedConsole() {
  const child = fakeProcess();
  const written: Record<string, unknown>[] = [];
  let buffer = '';
  child.stdin.setEncoding('utf8').on('data', (chunk: string) => {
    buffer += chunk;
    for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
      written.push(JSON.parse(buffer.slice(0, at)));
      buffer = buffer.slice(at + 1);
    }
  });
  const state = (fields: Record<string, unknown>) =>
    child.stdout.write(`${JSON.stringify({ t: 'state', controller: 'agent', ...fields })}\n`);
  return { child, written, state };
}

const page1 = { browserConnected: true, url: 'https://shop.example/', title: 'Shop', dialog: null, textFocus: false };

describe('the browser state from the console', () => {
  it('reads the browser fields of a state line, and nothing it cannot believe', () => {
    expect(browserState(page1)).toEqual({
      connected: true,
      url: 'https://shop.example/',
      title: 'Shop',
      textFocus: false,
    });
    expect(browserState({ ...page1, title: '' })).not.toHaveProperty('title');
    expect(
      browserState({ ...page1, dialog: { type: 'confirm', message: 'Leave this page?' }, textFocus: true }),
    ).toEqual({
      connected: true,
      url: 'https://shop.example/',
      title: 'Shop',
      dialog: { type: 'confirm', message: 'Leave this page?' },
      textFocus: true,
    });
    expect(browserState({ browserConnected: 'yes', url: 3, dialog: { type: 'alert' }, textFocus: 1 })).toEqual(
      OFF_STATE,
    );
    expect(
      browserState({ ...page1, dialog: { type: 'alert', message: 'x'.repeat(10_000) } }).dialog?.message,
    ).toHaveLength(4096);
  });

  it('follows the console: each change once, off while the console is gone; a dialog answer goes to the console', async () => {
    const consoles: ReturnType<typeof scriptedConsole>[] = [];
    const lock = new TakeoverLock({
      attach: () => {
        const next = scriptedConsole();
        consoles.push(next);
        return next.child;
      },
      retryMs: 5,
    });
    const seen: BrowserState[] = [];
    lock.watchBrowser(state => seen.push(state));
    lock.start();
    expect(lock.browser).toEqual(OFF_STATE);
    const first = consoles[0]!;
    first.state(page1);
    first.state(page1);
    first.state({ ...page1, dialog: { type: 'alert', message: 'Saved' } });
    await until(() => seen.length === 2);
    expect(lock.browser.dialog).toEqual({ type: 'alert', message: 'Saved' });

    expect(lock.answerDialog(true)).toBe(true);
    await until(() => first.written.some(message => message.t === 'dialog'));
    expect(first.written).toEqual([
      { t: 'hello', watch: false },
      { t: 'dialog', accept: true },
    ]);

    first.child.kill();
    await until(() => seen.length === 3);
    expect(seen.at(-1)).toEqual(OFF_STATE);
    expect(lock.holder).toBeUndefined();
    await until(() => consoles.length === 2);
    lock.close();
  });
});

describe('browser.state through the real host', () => {
  const hosts: Host[] = [];
  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.close();
  });

  it('sends the state after welcome and on change, and passes the answer to the dialog on', async () => {
    const box = scriptedConsole();
    const host = createHost({
      config: config(mkdtempSync(join(tmpdir(), 'mose-browser-state-'))),
      log: () => {},
      model: () => undefined,
      runner: fakeRunner([]),
      attachConsole: () => box.child,
      vncPipe: fakeVncPipe,
    });
    hosts.push(host);
    box.state(page1);
    const base = await listen(host);
    const p = page(base, await signUp(base));
    await p.opened;
    await until(() => p.of('browser.state').length === 1);
    expect(p.of('browser.state')[0]).toEqual({
      t: 'browser.state',
      connected: true,
      url: 'https://shop.example/',
      title: 'Shop',
      textFocus: false,
    });

    box.state({ ...page1, dialog: { type: 'confirm', message: 'Leave this page?' } });
    await until(() => p.of('browser.state').length === 2);
    expect(p.of('browser.state')[1]?.dialog).toEqual({ type: 'confirm', message: 'Leave this page?' });

    p.send({ t: 'browser.takeover' });
    p.send({ t: 'browser.dialog', accept: false });
    await until(() => box.written.some(message => message.t === 'dialog'));
    expect(box.written.slice(-2)).toEqual([{ t: 'takeover' }, { t: 'dialog', accept: false }]);
    // Neither failed: an answer that comes after them finds no error before it.
    p.send({ t: 'conversation.load', requestId: 'l1', conversation: 'main' });
    await until(() => p.of('chat.reset').some(reset => reset.requestId === 'l1'));
    expect(p.of('error')).toEqual([]);
    p.socket.close();
  });
});
