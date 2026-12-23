// chromiumControl's restart: Chromium inside the browser container first; the container itself only when the host
// runs the box (MOSE_BOX=off leaves the box's containers to whoever runs it). No Docker.
import { describe, expect, it } from 'vitest';
import type { BoxCompose } from '../../src/box/compose.ts';
import { chromiumControl } from '../../src/browser/control.ts';

function compose(chromiumRestarts: boolean) {
  const ran: string[][] = [];
  const fake: BoxCompose = {
    spawn: () => {
      throw new Error('not used');
    },
    run: async args => {
      ran.push(args);
      const code = args.includes('--restart-browser') && !chromiumRestarts ? 1 : 0;
      return { code, stdout: '', stderr: '' };
    },
  };
  return { fake, ran };
}

describe('chromiumControl.restart', () => {
  it('restarts only Chromium when that works', async () => {
    const { fake, ran } = compose(true);
    expect(await chromiumControl(fake).restart()).toBe(true);
    expect(ran.map(args => args[0])).toEqual(['exec']);
  });

  it('restarts and brings up the browser container when the host runs the box', async () => {
    const { fake, ran } = compose(false);
    expect(await chromiumControl(fake).restart()).toBe(true);
    expect(ran.map(args => args[0])).toEqual(['exec', 'restart', 'up']);
  });

  it('never touches the containers with MOSE_BOX=off', async () => {
    const { fake, ran } = compose(false);
    expect(await chromiumControl(fake, () => {}, false).restart()).toBe(false);
    expect(ran.map(args => args[0])).toEqual(['exec']);
  });
});
