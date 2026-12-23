// Probe and restart of Chromium in the box's `browser` service (box/stack: /app/browser.mjs).
import type { BoxCompose } from '../box/compose.ts';

export interface ChromiumControl {
  probe(): Promise<boolean>;
  restart(): Promise<boolean>;
}

/** `manageBox` false (MOSE_BOX=off): the box is someone else's, so a restart never restarts or creates its containers. */
export function chromiumControl(
  compose: BoxCompose,
  log: (line: string) => void = () => {},
  manageBox = true,
): ChromiumControl {
  return {
    probe: async () =>
      (await compose.run(['exec', '-T', 'browser', 'node', '/app/browser.mjs', '--healthcheck'], { timeoutMs: 20_000 }))
        .code === 0,
    restart: async () => {
      log('[browser] restarting Chromium');
      // Browser.close first so cookies reach the disk; a hung Chromium is killed after a few seconds.
      if (
        (
          await compose.run(['exec', '-T', 'browser', 'node', '/app/browser.mjs', '--restart-browser'], {
            timeoutMs: 60_000,
          })
        ).code === 0
      )
        return true;
      if (!manageBox) return false;
      log('[browser] restarting the browser container');
      if ((await compose.run(['restart', '-t', '10', 'browser'], { timeoutMs: 60_000 })).code !== 0) return false;
      return (
        (
          await compose.run(['up', '-d', '--no-build', '--wait', '--wait-timeout', '90', 'browser'], {
            timeoutMs: 105_000,
          })
        ).code === 0
      );
    },
  };
}
