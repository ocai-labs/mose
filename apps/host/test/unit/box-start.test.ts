// startBox checks the box's compose configuration against the security rules before it creates anything. No Docker.
import { describe, expect, it } from 'vitest';
import type { BoxCompose } from '../../src/box/compose.ts';
import { startBox } from '../../src/box/start.ts';
import type { ChromiumControl } from '../../src/browser/control.ts';
import { fakeProcess } from './helpers/fake-box.ts';

function setup(checkConfig: () => { service: string; rule: string; message: string }[]) {
  const spawned: string[][] = [];
  const blocked: string[][] = [];
  const compose: BoxCompose = {
    spawn: args => {
      spawned.push(args);
      const child = fakeProcess();
      setImmediate(() => child.emit('close', 0));
      return child;
    },
    run: async () => ({ code: 0, stdout: '', stderr: '' }),
  };
  const browser = { probe: async () => true, restart: async () => false } as unknown as ChromiumControl;
  const lines: string[] = [];
  const start = () =>
    startBox({
      project: 'mose-box',
      stackRoot: '/nowhere',
      compose,
      browser,
      log: line => lines.push(line),
      checkConfig,
      lanBlock: async networks => {
        blocked.push(networks);
        return ['br-test'];
      },
      buildRuntime: async () => {},
      checkRuntime: async () => {},
    });
  return { spawned, blocked, lines, start };
}

describe('startBox configuration check', () => {
  it('refuses to start on a violation, naming only the rule ids', async () => {
    const secret = 'sk-very-secret';
    const { spawned, lines, start } = setup(() => [
      { service: 'browser', rule: 'PRIVILEGED', message: `Privileged mode with ${secret}` },
      { service: 'files', rule: 'PRIVILEGED', message: 'again' },
      { service: 'agent-core', rule: 'CAP_DROP_ALL', message: 'caps' },
    ]);
    const error: Error = await start().then(
      () => {
        throw new Error('startBox should have rejected');
      },
      (caught: Error) => caught,
    );
    expect(error.message).toContain('PRIVILEGED, CAP_DROP_ALL');
    expect(error.message).not.toContain(secret);
    expect(lines.join('\n')).not.toContain(secret);
    expect(spawned.some(args => args.includes('up'))).toBe(false);
  });

  it('starts the box when the configuration has no violations', async () => {
    const { spawned, start } = setup(() => []);
    await start();
    expect(spawned.map(args => args.slice(0, 2))).toEqual([
      ['up', '--no-start'],
      ['up', '-d'],
    ]);
    expect(spawned[0]).toEqual(expect.arrayContaining(['agent-core', 'browser', 'files', 'work']));
  });

  it('puts the LAN block on every box network, the work network too', async () => {
    const { blocked, start } = setup(() => []);
    await start();
    expect(blocked).toEqual([['mose-box_browser-net', 'mose-box_outside', 'mose-box_work-net']]);
  });
});
