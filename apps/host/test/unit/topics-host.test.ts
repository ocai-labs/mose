// A topic through the real host (createHost) and a page on /ws, with a scripted model and a fake box: the topic's
// browser call hits a sign-in and waits; main keeps working meanwhile; the user takes the browser over and hands it
// back, and the topic's task continues by itself (not main's). The topic gets its title after the first turn, and
// it and its unread mark survive a restart.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHost, type Host } from '../../src/app.ts';
import type { ObjectCaller } from '../../src/model/object.ts';
import { fakeConsole, fakeRunner, fakeVncPipe } from './helpers/fake-box.ts';
import { config, listen, page, signUp } from './helpers/host-page.ts';
import { promptText, scriptedModel, until } from './helpers/scripted-model.ts';

const brain = (call: { prompt: unknown[] }) => {
  const prompt = call.prompt as any[];
  const last = prompt.at(-1);
  if (JSON.stringify(prompt).includes('what time')) return { text: 'It is noon.' };
  if (last.role === 'tool')
    return JSON.stringify(last).includes('sign-in form')
      ? { text: 'Please sign in, then hand the browser back.' }
      : { text: 'Ordered.' };
  if (promptText(last).includes('handed control back'))
    return { tools: [{ name: 'browser_snapshot', input: { url: 'https://shop.example/account' } }] };
  return { tools: [{ name: 'browser_navigate', input: { url: 'https://shop.example/' } }] };
};

describe('a topic in the real host', () => {
  const hosts: Host[] = [];
  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.close();
  });

  it('waits for the user without blocking main, resumes on handback, and is named after its first turn', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'mose-topic-host-'));
    const scripted = scriptedModel(Array.from({ length: 20 }, () => brain));
    const runner = fakeRunner([
      {
        success: false,
        content: [{ type: 'text', text: 'The page shows a sign-in form.' }],
        needsUser: 'login_required',
      },
      { success: true, content: [{ type: 'text', text: JSON.stringify({ title: 'Your account' }) }] },
    ]);
    const objects: ObjectCaller = { object: async () => ({ value: { title: 'Shop order' } }) as never };
    const parts = {
      config: config(stateDir),
      log: () => {},
      model: () => ({ id: 'test/scripted', model: scripted.model }),
      objects,
      runner,
      attachConsole: fakeConsole,
      vncPipe: fakeVncPipe,
    };
    const host = createHost(parts);
    hosts.push(host);
    const base = await listen(host);
    const cookie = await signUp(base);
    const p = page(base, cookie);
    await p.opened;
    await until(() => p.of('chat.topics').length > 0);

    p.send({ t: 'topic.create', requestId: 'r1', text: 'Order from the shop' });
    await until(() => p.of('topic.created').length > 0);
    const id = p.of('topic.created')[0]!.conversation;
    const topicTurn = () =>
      p
        .of('chat.turn')
        .filter(turn => turn.conversation === id)
        .at(-1);
    const mainTurn = () =>
      p
        .of('chat.turn')
        .filter(turn => turn.conversation === undefined)
        .at(-1);
    await until(() => topicTurn()?.phase === 'idle' && topicTurn()?.pending?.kind === 'browser');
    expect(topicTurn()).toMatchObject({ pending: { reason: 'login_required' } });
    await until(() => p.of('chat.topics').at(-1)?.topics[0]?.title === 'Shop order');

    // Main is not blocked: it answers, keeps its browser tools and shows no wait.
    p.send({ t: 'chat.send', text: 'what time is it?' });
    await until(() => p.of('chat.item').some(m => m.item.kind === 'agent' && m.item.text === 'It is noon.'));
    await until(() => mainTurn()?.phase === 'idle');
    expect(mainTurn()?.pending).toBeUndefined();
    expect(scripted.calls.at(-1)!.tools).toContain('browser_navigate');
    expect(p.of('chat.item').find(m => m.item.kind === 'agent' && m.item.text === 'It is noon.')?.conversation).toBe(
      undefined,
    );

    // Take over and hand back: the topic's task continues by itself.
    p.send({ t: 'browser.takeover' });
    await until(() => p.of('browser.holder').at(-1)?.holder === 'user');
    p.send({ t: 'browser.release' });
    await until(() =>
      p.of('chat.item').some(m => m.conversation === id && m.item.kind === 'agent' && m.item.text === 'Ordered.'),
    );
    await until(() => topicTurn()?.phase === 'idle');
    expect(topicTurn()?.pending).toBeUndefined();
    expect(runner.resumes()).toBe(1);
    expect(runner.calls.map(call => call.tool)).toEqual(['browser_navigate', 'browser_snapshot']);
    // The takeover log says what it was for: the topic's wait, its page and reason.
    expect(p.of('takeovers').at(-1)?.takeovers[0]).toMatchObject({
      conversation: id,
      url: 'https://shop.example/',
      reason: 'The site needs you to sign in',
    });
    expect(
      p.of('chat.turn').filter(turn => turn.conversation === undefined && turn.phase === 'preparing'),
    ).toHaveLength(1);
    await until(() => p.of('chat.topics').at(-1)?.topics[0]?.unread === true);

    // A restart: the topic, its title, history and unread mark are still there.
    p.socket.close();
    await host.close();
    hosts.length = 0;
    const again = createHost({ ...parts, model: () => ({ id: 'test/scripted', model: scriptedModel([]).model }) });
    hosts.push(again);
    const p2 = page(await listen(again), cookie);
    await p2.opened;
    await until(() => p2.of('chat.topics').length > 0);
    expect(p2.of('chat.topics')[0]!.topics).toEqual([
      expect.objectContaining({ id, title: 'Shop order', unread: true, busy: false }),
    ]);
    p2.send({ t: 'conversation.load', requestId: 'g1', conversation: id });
    await until(() => p2.of('chat.reset').length === 2);
    const reset = p2.of('chat.reset')[1]!;
    expect(reset.conversation).toBe(id);
    expect(reset.items.filter(item => item.kind === 'agent').map(item => (item as { text: string }).text)).toEqual([
      'Please sign in, then hand the browser back.',
      'Ordered.',
    ]);
    p2.socket.close();
  });
});
