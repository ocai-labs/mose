// A takeover with nothing waiting for the user, through the real host (createHost) and a page on /ws: the console
// makes its lease new at every takeover, as agent-core's does, and the runner's session fails an action under another
// lease as "intervened" until it is resumed. After the user takes the idle browser and hands it back, the next task's
// browser call still runs.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHost, type Host } from '../../src/app.ts';
import { fakeConsole, fakeRunner, fakeVncPipe } from './helpers/fake-box.ts';
import { config, listen, page, signUp } from './helpers/host-page.ts';
import { scriptedModel, until } from './helpers/scripted-model.ts';

describe('a takeover outside a wait, in the real host', () => {
  const hosts: Host[] = [];
  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.close();
  });

  it('leaves the browser usable for the next task', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'mose-takeover-'));
    const look = { tools: [{ name: 'browser_snapshot', input: { url: 'https://shop.example/' } }] };
    const scripted = scriptedModel([look, { text: 'Looked.' }, look, { text: 'Looked again.' }]);
    let epoch = 1;
    let session = epoch;
    const runner = fakeRunner([]);
    const resume = runner.resume;
    runner.resume = async () => {
      await resume();
      session = epoch;
    };
    runner.call = async (tool, args) => {
      runner.calls.push({ tool, args });
      return session === epoch
        ? { success: true, content: [{ type: 'text', text: '{"title":"Shop"}' }] }
        : {
            success: false,
            content: [{ type: 'text', text: 'The user used the browser since your last action.' }],
            needsUser: 'unexpected',
            detail: { control: 'intervened' },
          };
    };
    const attachConsole = () => {
      const child = fakeConsole();
      child.stdin.on('data', (chunk: Buffer | string) => {
        if (String(chunk).includes('"takeover"')) epoch++;
      });
      return child;
    };
    const host = createHost({
      config: config(stateDir),
      log: () => {},
      model: () => ({ id: 'test/scripted', model: scripted.model }),
      runner,
      attachConsole,
      vncPipe: fakeVncPipe,
    });
    hosts.push(host);
    const base = await listen(host);
    const p = page(base, await signUp(base));
    await p.opened;
    const agentSaid = (text: string) => p.of('chat.item').some(m => m.item.kind === 'agent' && m.item.text === text);

    p.send({ t: 'chat.send', text: 'look at the shop' });
    await until(() => agentSaid('Looked.'));
    await until(() => p.of('chat.turn').at(-1)?.phase === 'idle');

    p.send({ t: 'browser.takeover' });
    await until(() => p.of('browser.holder').at(-1)?.holder === 'user');
    p.send({ t: 'browser.release' });
    await until(() => p.of('browser.holder').at(-1)?.holder === 'agent');

    p.send({ t: 'chat.send', text: 'look again' });
    await until(() => agentSaid('Looked again.'));
    await until(() => p.of('chat.turn').at(-1)?.phase === 'idle');
    expect(p.of('chat.turn').at(-1)?.pending).toBeUndefined();
    expect(runner.calls).toHaveLength(2);
    expect(JSON.stringify(scripted.calls.at(-1)!.prompt.at(-1))).toContain('Shop');
    p.socket.close();
  });
});
