// Scheduled tasks through the real host (createHost) and a page on /ws, with a scripted model and a fake box: the
// user's turn creates a task; Run now starts its run, the page's list shows it running, and a second Run now meanwhile
// is refused with the page's fixed text (no skip row); the run notes a fact and reports no_change, so it is dropped
// and its note leaves the memory inbox with it.
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHost, type Host } from '../../src/app.ts';
import type { ObjectCaller } from '../../src/model/object.ts';
import { fakeConsole, fakeRunner, fakeVncPipe } from './helpers/fake-box.ts';
import { config, listen, page, signUp } from './helpers/host-page.ts';
import { deferred, promptText, scriptedModel, until } from './helpers/scripted-model.ts';

const NOTE = 'The user tracks the price of example.com';

describe('a scheduled task in the real host', () => {
  const hosts: Host[] = [];
  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.close();
  });

  it('shows its run as running, refuses Run now meanwhile, and drops a no_change run with its notes', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'mose-schedule-host-'));
    const gate = deferred<void>();
    const brain = (call: { prompt: unknown[] }) => {
      const prompt = call.prompt as any[];
      const last = prompt.at(-1);
      if (last.role === 'tool')
        return { text: JSON.stringify(last).includes('reported') ? 'No change.' : 'Scheduled.' };
      if (promptText(last).includes('Scheduled run #'))
        return {
          gate: gate.promise,
          tools: [
            { name: 'memory_note', input: { text: NOTE } },
            { name: 'run_report', input: { status: 'no_change', summary: 'Still $12' } },
          ],
        };
      return {
        tools: [
          {
            name: 'schedule_create',
            input: { kind: 'task', title: 'Price', prompt: 'Check the price', when: { everyMinutes: 60 } },
          },
        ],
      };
    };
    const scripted = scriptedModel(Array.from({ length: 10 }, () => brain));
    const objects: ObjectCaller = { object: async () => ({ failed: true, reason: 'unused' }) as never };
    const host = createHost({
      config: config(stateDir),
      log: () => {},
      model: () => ({ id: 'test/scripted', model: scripted.model }),
      objects,
      runner: fakeRunner([]),
      attachConsole: fakeConsole,
      vncPipe: fakeVncPipe,
    });
    hosts.push(host);
    const base = await listen(host);
    const p = page(base, await signUp(base));
    await p.opened;

    p.send({ t: 'chat.send', text: 'Check the price of example.com every hour' });
    await until(() => p.of('chat.item').some(m => m.item.kind === 'agent' && m.item.text === 'Scheduled.'));
    await until(() => p.lastTurn()?.phase === 'idle');
    const listed = () => p.of('schedules').at(-1)?.schedules[0];
    await until(() => listed() !== undefined);
    const id = listed()!.id;
    expect(listed()?.running).toBeUndefined();

    p.send({ t: 'schedule.action', requestId: 'run-1', scheduleId: id, action: 'runNow' });
    await until(() => listed()?.running === true);
    p.send({ t: 'schedule.action', requestId: 'run-2', scheduleId: id, action: 'runNow' });
    await until(() => p.of('error').some(e => e.requestId === 'run-2'));
    expect(p.of('error').find(e => e.requestId === 'run-2')).toMatchObject({
      code: 'input',
      message: 'It is already running.',
    });
    expect(listed()?.runs?.filter(r => r.status === 'skipped') ?? []).toEqual([]);

    gate.resolve();
    await until(() => listed()?.lastStatus === 'no_change' && listed()?.running === undefined);
    expect(listed()).toMatchObject({ runCount: 1, lastResult: 'Still $12' });
    expect(listed()?.runs?.map(r => r.status)).toEqual(['no_change']);
    await until(() => p.lastTurn()?.phase === 'idle');
    expect(readFileSync(join(stateDir, 'memory', 'inbox.md'), 'utf8')).not.toContain(NOTE);
  });
});
