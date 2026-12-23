// Brings the box up the way the host↔box contract says: check the compose configuration against the security rules,
// build the runtime bundle, create the containers and networks without starting them, put the LAN block on the
// networks, then start and wait for health. The box never runs without the LAN block: if it cannot be put in place,
// the host does not start.
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import {
  boxNetworks,
  ComposeSourceError,
  checkProductConfig,
  renderCompose,
  type Violation,
} from '@mose/stack/config-check';
import { applyLanBlock } from '@mose/stack/lan-block';
import { checkRuntimeBuilds } from '@mose/stack/runtime-build';
import type { ChromiumControl } from '../browser/control.ts';
import type { BoxCompose } from './compose.ts';

export const BOX_SERVICES = ['agent-core', 'browser', 'files', 'work'];

export interface BoxStartOptions {
  project: string;
  stackRoot: string;
  compose: BoxCompose;
  browser: ChromiumControl;
  log(line: string): void;
  /** Injected for tests. */
  checkConfig?(): Violation[] | Promise<Violation[]>;
  lanBlock?(networks: string[]): Promise<string[]>;
  buildRuntime?(): Promise<void>;
  checkRuntime?(): Promise<void>;
}

/** A command whose output goes to the host log as it comes (image builds take minutes). */
function streamed(
  child: ReturnType<BoxCompose['spawn']>,
  log: (line: string) => void,
  timeoutMs: number,
): Promise<number | null> {
  return new Promise(resolve => {
    const forward = (prefix: string) => {
      let buffer = '';
      return (chunk: string) => {
        buffer += chunk;
        for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
          const line = buffer.slice(0, at).trimEnd();
          buffer = buffer.slice(at + 1);
          if (line) log(`${prefix}${line}`);
        }
      };
    };
    child.stdout.setEncoding('utf8').on('data', forward('[box] '));
    child.stderr.setEncoding('utf8').on('data', forward('[box] '));
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.once('error', error => {
      clearTimeout(timer);
      log(`[box] ${error.message}`);
      resolve(null);
    });
    child.once('close', code => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

const buildRuntimeDefault = (stackRoot: string, log: (line: string) => void) => () =>
  new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [join(stackRoot, 'scripts/build-runtime.mjs')], {
      cwd: stackRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (output = (output + chunk).slice(-2000)));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (output = (output + chunk).slice(-2000)));
    child.once('error', reject);
    child.once('close', code => {
      if (code === 0) resolve();
      else {
        log(`[box] ${output.trim()}`);
        reject(new Error(`build-runtime.mjs exited with ${code}`));
      }
    });
  });

export async function startBox(options: BoxStartOptions): Promise<void> {
  const { project, compose, log } = options;
  const checkConfig = options.checkConfig ?? (() => checkProductConfig(renderCompose(['compose.yaml'], project)));
  const lanBlock = options.lanBlock ?? applyLanBlock;
  const buildRuntime = options.buildRuntime ?? buildRuntimeDefault(options.stackRoot, log);
  const checkRuntime = options.checkRuntime ?? (() => checkRuntimeBuilds({ project, cwd: options.stackRoot, log }));

  // The security rules the box tests hold the compose configuration to; the error names only rule ids, never the
  // rendered configuration (it can hold credentials).
  const violations = await Promise.resolve()
    .then(checkConfig)
    .catch((error: unknown) => {
      if (error instanceof ComposeSourceError) return error.violations;
      throw new Error(
        `Could not check the box configuration: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  if (violations.length)
    throw new Error(
      `The box configuration breaks the security rules (${[...new Set(violations.map(v => v.rule))].join(', ')})`,
    );
  log('[box] Building the browser-tools runtime…');
  await buildRuntime();
  // A Chromium left hung by the last run keeps its container up but unhealthy; `up --wait` would only time out.
  if (!(await options.browser.probe()) && (await options.browser.restart()))
    log('[box] The previous browser was unresponsive and has been restarted');
  log('[box] Building and creating the box containers…');
  if ((await streamed(compose.spawn(['up', '--no-start', '--build', ...BOX_SERVICES]), log, 30 * 60_000)) !== 0)
    throw new Error('Could not build or create the box containers');
  // Every network of the box, as the configuration check names them: the browser's and the work container's ways out.
  const bridges = await lanBlock(boxNetworks.map(network => `${project}_${network}`)).catch((error: unknown) => {
    throw new Error(`Could not put the LAN block in place: ${error instanceof Error ? error.message : String(error)}`);
  });
  log(`[box] LAN block in place (${bridges.join(', ')})`);
  if (
    (await streamed(compose.spawn(['up', '-d', '--wait', '--wait-timeout', '180', ...BOX_SERVICES]), log, 200_000)) !==
    0
  )
    throw new Error('The box containers did not become healthy');
  await checkRuntime();
  log('[box] Box is up');
}

/** Whether the viewer's VNC input reaches the browser (only while the user holds it). */
export function viewerInput(compose: BoxCompose, log: (line: string) => void) {
  return async (on: boolean) => {
    const result = await compose.run(
      ['exec', '-T', 'browser', 'node', '/app/browser.mjs', '--viewer-input', on ? 'on' : 'off'],
      {
        timeoutMs: 15_000,
      },
    );
    if (result.code !== 0) log(`[vnc] Could not turn viewer input ${on ? 'on' : 'off'}: ${result.stderr.trim()}`);
  };
}
