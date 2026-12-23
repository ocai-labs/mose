import { mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  checkRuntimeBuilds,
  compareRuntimeBuild,
  expectedRuntimeHash,
  runtimeInputPaths,
} from '../../scripts/runtime-build.mjs';

const hash = 'a'.repeat(64);
const oldHash = 'b'.repeat(64);
const metadata = (value = hash) => JSON.stringify({ hash: value, builtAt: '2026-10-20T00:00:00.000Z' });

describe('runtime input fingerprint', () => {
  it('hashes content and relative filenames, including additions/deletions, independently of mtimes and checkout location', () => {
    const roots = [mkdtempSync(join(tmpdir(), 'runtime-a-')), mkdtempSync(join(tmpdir(), 'runtime-b-'))];
    function write(root: string, path: string, text: string) {
      const file = join(root, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
      return file;
    }
    try {
      for (const root of roots)
        for (const path of runtimeInputPaths) write(root, path.endsWith('/src') ? `${path}/entry.ts` : path, path);
      const [a, b] = roots as [string, string];
      const baseline = expectedRuntimeHash(a);
      expect(baseline).toMatch(/^[a-f0-9]{64}$/);
      expect(expectedRuntimeHash(b)).toBe(baseline);
      const browser = 'packages/browser-tools/src/browser/fix.ts';
      const added = write(a, browser, 'first');
      expect(expectedRuntimeHash(a)).not.toBe(baseline);
      const beforeEdit = expectedRuntimeHash(a);
      writeFileSync(added, 'other');
      utimesSync(added, 1, 1);
      expect(expectedRuntimeHash(a)).not.toBe(beforeEdit);
      writeFileSync(added, 'first');
      utimesSync(added, 2, 2);
      expect(expectedRuntimeHash(a)).toBe(beforeEdit);
      renameSync(added, join(dirname(added), 'renamed.ts'));
      expect(expectedRuntimeHash(a)).not.toBe(beforeEdit);
      rmSync(join(dirname(added), 'renamed.ts'));
      write(a, 'box/stack/docker/generated/build-info.json', metadata());
      write(a, 'apps/host/src/console.ts', 'host only');
      expect(expectedRuntimeHash(a)).toBe(baseline);
      for (const path of runtimeInputPaths.filter(path => !path.endsWith('/src'))) {
        write(a, path, `${path} changed`);
        expect(expectedRuntimeHash(a), path).not.toBe(baseline);
        write(a, path, path);
      }
    } finally {
      for (const root of roots) rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('runtime build comparison', () => {
  it('accepts only matching hashes and treats missing/malformed metadata as stale', () => {
    expect(compareRuntimeBuild(hash, metadata())).toBeUndefined();
    expect(compareRuntimeBuild(hash, metadata(oldHash))).toContain(`running ${oldHash}`);
    for (const text of [undefined, '', '{', 'null', '{}', '[]', metadata('short'), '{"hash":3}']) {
      expect(compareRuntimeBuild(hash, text)).toBeTypeOf('string');
    }
  });

  function dependencies(builds: Record<string, string | undefined>, running = Object.keys(builds)) {
    const run = vi.fn(async (_command: string, args: string[], _cwd: string) => {
      if (args.includes('ps')) return running.map(service => `id-${service} ${service}`).join('\n');
      const service = args[1]!.slice(3);
      if (builds[service] === undefined) throw Error('missing build-info');
      return builds[service]!;
    });
    return { project: 'lane-e', cwd: '/repo', expectedHash: hash, run, log: vi.fn() };
  }

  it('checks every running bundled service, skips Chromium, and requires agent-core', async () => {
    const deps = dependencies(Object.fromEntries(['agent-core', 'fixture-fake-internet'].map(s => [s, metadata()])), [
      'agent-core',
      'fixture-fake-internet',
      'browser',
    ]);
    await checkRuntimeBuilds(deps);
    expect(deps.run).toHaveBeenCalledTimes(3);
    expect(deps.run.mock.calls[0]![1]).toContain('label=com.docker.compose.project=lane-e');
    expect(deps.run.mock.calls[0]![1]).toContain('label=com.docker.compose.oneoff=False');
    expect(
      deps.run.mock.calls.slice(1).every(([, args]) => args.slice(-2).join(' ') === 'cat /app/build-info.json'),
    ).toBe(true);
    expect(deps.log).not.toHaveBeenCalled();
    await expect(checkRuntimeBuilds(dependencies({}, ['browser']))).rejects.toThrow(
      'agent-core: container is not running',
    );
  });

  it.each(['agent-core', 'fixture-fake-internet'])(
    'refuses a stale %s even when other bundles match',
    async service => {
      const deps = dependencies({ 'agent-core': metadata(), [service]: metadata(oldHash) });
      await expect(checkRuntimeBuilds(deps)).rejects.toThrow(
        'Container code is older than the source. Run build-runtime.mjs, then rebuild the box (up --build).',
      );
      await expect(checkRuntimeBuilds(deps)).rejects.toThrow(
        `${service} (id-${service}): expected ${hash}, running ${oldHash}`,
      );
    },
  );

  it('refuses old images without metadata and warns when allowStale overrides the refusal', async () => {
    const deps = dependencies({ 'agent-core': undefined });
    await expect(checkRuntimeBuilds(deps)).rejects.toThrow('missing or unreadable /app/build-info.json');
    await checkRuntimeBuilds({ ...deps, allowStale: true });
    expect(deps.log).toHaveBeenCalledWith(expect.stringContaining('[allow-stale]'));
  });

  it('checks every container when a bundled service is scaled', async () => {
    const deps = dependencies({ 'agent-core': metadata(), replica: metadata(oldHash) });
    deps.run.mockImplementation(async (_command, args) =>
      args[0] === 'ps'
        ? 'id-agent-core agent-core\nid-replica agent-core\n'
        : args[1] === 'id-agent-core'
          ? metadata()
          : metadata(oldHash),
    );
    await expect(checkRuntimeBuilds(deps)).rejects.toThrow(
      `agent-core (id-replica): expected ${hash}, running ${oldHash}`,
    );
  });

  it('fails clearly when Docker cannot list running services', async () => {
    const deps = dependencies({});
    deps.run.mockRejectedValue(new Error('Docker unavailable'));
    await expect(checkRuntimeBuilds(deps)).rejects.toThrow('list running Compose services');
  });
});
