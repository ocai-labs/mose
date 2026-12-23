import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { checkProductConfig, packageRoot, renderCompose } from '../../src/config-check.ts';

const exec = promisify(execFile);

it('starts exactly the four healthy product services and removes all project resources', async () => {
  const project = `test-smoke-${Date.now()}-${randomBytes(4).toString('hex')}`;
  const compose = ['compose', '-p', project, '-f', 'compose.yaml'];
  const docker = async (args: string[], timeout = 60_000) => {
    const { stdout } = await exec('docker', args, { cwd: packageRoot, timeout, maxBuffer: 4 * 1024 * 1024 });
    return stdout.trim();
  };
  execFileSync(process.execPath, ['scripts/build-runtime.mjs'], { cwd: packageRoot, stdio: 'pipe' });
  expect(checkProductConfig(renderCompose(['compose.yaml'], project))).toEqual([]);
  let primaryError: unknown;
  let failed = false;
  const cleanupErrors: unknown[] = [];
  try {
    await docker([...compose, 'up', '-d', '--build', '--wait', '--wait-timeout', '90'], 180_000);
    const ids = (await docker([...compose, 'ps', '--all', '--quiet'])).split(/\s+/).filter(Boolean);
    expect(ids).toHaveLength(4);
    const containers = JSON.parse(await docker(['inspect', ...ids])) as {
      State: { Status: string; Health: { Status: string } };
      Config: { User: string; Labels: Record<string, string> };
      HostConfig: {
        ReadonlyRootfs: boolean;
        Privileged: boolean;
        CapDrop: string[];
        SecurityOpt: string[];
        PidsLimit: number;
        Memory: number;
        NanoCpus: number;
        PortBindings: object | null;
        NetworkMode: string;
      };
    }[];
    expect(containers.map(container => container.Config.Labels['com.docker.compose.service']).sort()).toEqual([
      'agent-core',
      'browser',
      'files',
      'work',
    ]);
    for (const container of containers) {
      expect(container.State.Status).toBe('running');
      expect(container.State.Health.Status).toBe('healthy');
      expect(container.Config.User).toBe('1000:1000');
      expect(container.HostConfig.ReadonlyRootfs).toBe(true);
      expect(container.HostConfig.Privileged).toBe(false);
      expect(container.HostConfig.CapDrop).toContain('ALL');
      expect(container.HostConfig.SecurityOpt).toContain('no-new-privileges:true');
      const service = container.Config.Labels['com.docker.compose.service'] as
        | 'agent-core'
        | 'browser'
        | 'files'
        | 'work';
      const large = service === 'browser' || service === 'work';
      expect(container.HostConfig.PidsLimit).toBe({ 'agent-core': 128, browser: 1024, files: 64, work: 256 }[service]);
      expect(container.HostConfig.Memory).toBe(
        { 'agent-core': 512, browser: 3072, files: 128, work: 2048 }[service] * 1024 * 1024,
      );
      expect(container.HostConfig.NanoCpus).toBe(large ? 2_000_000_000 : 250_000_000);
      if (service === 'files') expect(container.HostConfig.NetworkMode).toBe('none');
      expect(Object.keys(container.HostConfig.PortBindings ?? {})).toEqual([]);
    }
  } catch (error) {
    failed = true;
    primaryError = error;
  } finally {
    // Always runs even when build/start/health assertions fail. No fixture is ever started.
    try {
      await docker([...compose, 'down', '-v', '--remove-orphans', '--rmi', 'local']);
    } catch (error) {
      cleanupErrors.push(error);
    }
    for (const args of [
      ['ps', '-a', '-q'],
      ['network', 'ls', '-q'],
      ['volume', 'ls', '-q'],
    ]) {
      try {
        if (await docker([...args, '--filter', `label=com.docker.compose.project=${project}`], 10_000)) {
          cleanupErrors.push(new Error(`Smoke cleanup left project resources: ${args.join(' ')}`));
        }
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
  }
  if (cleanupErrors.length) {
    throw new AggregateError(
      failed ? [primaryError, ...cleanupErrors] : cleanupErrors,
      failed ? 'Smoke test failed; cleanup also reported problems (primary error first).' : 'Smoke cleanup failed.',
      failed ? { cause: primaryError } : undefined,
    );
  }
  if (failed) throw primaryError;
}, 360_000);
