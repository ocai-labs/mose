// The whole chain without Docker or a real model: the real host (createHost) on a port, a page signing in and
// talking over /ws, a scripted model, and a fake box (runner, takeover console, VNC pipe). The scenario: the agent
// opens a shop, hits a sign-in, waits; the user takes the browser over and hands it back; the task continues by
// itself, notes what it did (untrusted: the browser was used) and answers. Then the host restarts on the same state.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHost, type Host } from '../../src/app.ts';
import { fakeConsole, fakeRunner, fakeVncPipe } from './helpers/fake-box.ts';
import { config, listen, page } from './helpers/host-page.ts';
import { scriptedModel, until } from './helpers/scripted-model.ts';

const THUMB = 'VGh1bWJuYWlsUGljdHVyZQ==';

describe('the whole chain', () => {
  const hosts: Host[] = [];
  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.close();
  });

  it('runs a browser task through a sign-in, a takeover and a handback, and survives a restart', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'mose-replay-'));
    const scripted = scriptedModel([
      { text: 'Opening the shop.', tools: [{ name: 'browser_navigate', input: { url: 'https://shop.example/' } }] },
      { text: 'The shop asks you to sign in. Take over the browser, sign in, then hand it back.' },
      { tools: [{ name: 'browser_snapshot', input: { url: 'https://shop.example/account' } }] },
      { tools: [{ name: 'memory_note', input: { text: 'Usual shop order placed on shop.example' } }] },
      { text: 'Your usual order is placed.' },
    ]);
    const runner = fakeRunner([
      {
        success: false,
        content: [{ type: 'text', text: 'The page shows a sign-in form.' }],
        needsUser: 'login_required',
      },
      {
        success: true,
        content: [
          { type: 'text', text: JSON.stringify({ title: 'Your account', url: 'https://shop.example/account?sid=1' }) },
        ],
        thumbnail: THUMB,
      },
    ]);
    const parts = {
      config: config(stateDir),
      log: () => {},
      model: () => ({ id: 'test/scripted', model: scripted.model }),
      runner,
      attachConsole: fakeConsole,
      vncPipe: fakeVncPipe,
    };
    const host = createHost(parts);
    hosts.push(host);
    const base = await listen(host);

    const setup = await fetch(`${base}/api/auth/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ username: 'ada', password: 'correct horse' }),
    });
    expect(setup.status).toBe(204);
    const cookie = setup.headers.get('set-cookie')!.split(';')[0]!;
    expect((await fetch(`${base}/`)).headers.get('content-security-policy')).toContain("script-src 'self'");

    const p = page(base, cookie);
    await p.opened;
    await until(() => p.of('browser.holder').length > 0);
    expect(p.of('welcome')[0]).toMatchObject({ protocol: 1, agentName: 'Mose' });
    expect(p.of('chat.model')[0]).toMatchObject({ model: 'test/scripted' });

    // 1. The task hits a sign-in and waits for the user.
    p.send({ t: 'chat.send', text: 'Order the usual from the shop' });
    await until(() => p.lastTurn()?.phase === 'idle' && p.lastTurn()?.pending?.kind === 'browser');
    expect(p.lastTurn()).toMatchObject({ last: { outcome: 'completed' }, pending: { reason: 'login_required' } });
    const card = p
      .of('chat.item')
      .map(m => m.item)
      .filter(item => item.kind === 'tool')
      .at(-1);
    expect(card).toMatchObject({ tool: 'browser_navigate', done: true, presentation: { status: 'user_turn' } });

    // 2. The user takes over (VNC input on), then hands back; the task continues by itself.
    p.send({ t: 'browser.takeover' });
    await until(() => p.of('browser.holder').at(-1)?.holder === 'user');
    p.send({ t: 'browser.release' });
    await until(() =>
      p
        .of('chat.item')
        .some(m => m.item.kind === 'agent' && m.item.done && m.item.text === 'Your usual order is placed.'),
    );
    await until(() => p.lastTurn()?.phase === 'idle');
    expect(p.lastTurn()?.pending).toBeUndefined();
    expect(p.lastTurn()?.last?.outcome).toBe('completed');
    expect(runner.resumes()).toBe(1);
    expect(runner.calls.map(call => call.tool)).toEqual(['browser_navigate', 'browser_snapshot']);

    // The snapshot's card shows the picture and a clean URL; the model never got the picture.
    const snapshot = p
      .of('chat.item')
      .map(m => m.item)
      .filter(item => item.kind === 'tool' && item.tool === 'browser_snapshot')
      .at(-1);
    expect(snapshot).toMatchObject({
      presentation: { url: 'https://shop.example/account', thumbnail: `data:image/jpeg;base64,${THUMB}` },
    });
    expect(JSON.stringify(scripted.calls.map(call => call.prompt))).not.toContain(THUMB);
    // The resumed turn's model call was told the user handed the browser back; the local time rides on user turns.
    expect(JSON.stringify(scripted.calls[2]!.prompt)).toMatch(/User local time/);

    // A note from a turn that used the browser is untrusted.
    const memoryFile = (await import('node:fs')).readFileSync(join(stateDir, 'memory', 'inbox.md'), 'utf8');
    expect(memoryFile).toMatch(/\[untrusted\].*Usual shop order placed/);

    // VNC: ready frame, then RFB both ways.
    const vnc = new WebSocket(`${base.replace('http', 'ws')}/vnc`, { headers: { origin: base, cookie } } as never);
    vnc.binaryType = 'arraybuffer';
    const frames: (string | ArrayBuffer)[] = [];
    vnc.onmessage = event => frames.push(event.data);
    await until(() => frames.length >= 2);
    expect(frames[0]).toBe('{"t":"vnc.ready"}');
    expect(Buffer.from(frames[1] as ArrayBuffer).toString()).toBe('RFB 003.008\n');
    vnc.close();

    // 3. A restart on the same state: history and account are still there.
    p.socket.close();
    await host.close();
    hosts.length = 0;
    const again = createHost({ ...parts, model: () => ({ id: 'test/scripted', model: scriptedModel([]).model }) });
    hosts.push(again);
    const base2 = await listen(again);
    const p2 = page(base2, cookie);
    await p2.opened;
    await until(() => p2.of('chat.reset').length > 0);
    const reset = p2.of('chat.reset')[0]!;
    expect(reset.items.filter(item => item.kind === 'user').map(item => (item as { text: string }).text)).toEqual([
      'Order the usual from the shop',
    ]);
    expect(reset.turn).toMatchObject({ phase: 'idle', last: { outcome: 'completed' } });
    p2.socket.close();
  });
});
