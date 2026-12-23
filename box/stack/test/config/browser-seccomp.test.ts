import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { checkProductConfig, isBrowserSeccompContent, packageRoot, renderCompose } from '../../src/config-check.ts';

it('locks the approved browser seccomp bytes', () => {
  const path = resolve(packageRoot, 'docker/seccomp-browser.json');
  const original = readFileSync(path);
  expect(isBrowserSeccompContent(original)).toBe(true);
  expect(isBrowserSeccompContent(Buffer.concat([original, Buffer.from('\n')]))).toBe(false);
  expect(
    isBrowserSeccompContent(readFileSync(resolve(packageRoot, 'test/config/fixtures/seccomp-browser-modified.json'))),
  ).toBe(false);
});

it('rejects modified content at the approved path through the complete checker', () => {
  // Isolate filesystem mutation from the product and concurrent Docker smoke test.
  const isolated = mkdtempSync(resolve(packageRoot, '.seccomp-regression-'));
  try {
    mkdirSync(resolve(isolated, 'src'));
    mkdirSync(resolve(isolated, 'docker'));
    for (const file of [
      'src/config-check.ts',
      'docker/Dockerfile',
      'docker/Dockerfile.browser',
      'docker/Dockerfile.agent',
      'docker/Dockerfile.work',
      'docker/seccomp-browser.json',
    ]) {
      copyFileSync(resolve(packageRoot, file), resolve(isolated, file));
    }
    const config = renderCompose();
    for (const service of Object.values(config.services as Record<string, { build: { context: string } }>)) {
      service.build.context = isolated;
    }
    const code = `import { checkProductConfig } from ${JSON.stringify(pathToFileURL(resolve(isolated, 'src/config-check.ts')).href)};
      console.log(JSON.stringify(checkProductConfig(JSON.parse(process.argv[1]))));`;
    const check = () =>
      JSON.parse(
        execFileSync(process.execPath, ['--input-type=module', '-e', code, JSON.stringify(config)], {
          encoding: 'utf8',
        }),
      );
    expect(check()).toEqual([]);
    writeFileSync(resolve(isolated, 'docker/seccomp-browser.json'), '{"defaultAction":"SCMP_ACT_ALLOW"}\n');
    expect(check()).toContainEqual(expect.objectContaining({ service: 'browser', rule: 'BROWSER_SECCOMP' }));
    expect(check()).not.toContainEqual(expect.objectContaining({ rule: 'CORE_DUMPS' }));
    const dockerfile = readFileSync(resolve(isolated, 'docker/Dockerfile.browser'), 'utf8');
    writeFileSync(resolve(isolated, 'docker/Dockerfile.browser'), dockerfile.replace(/^ENTRYPOINT .*\n/m, ''));
    expect(check()).toContainEqual(expect.objectContaining({ service: 'browser', rule: 'CORE_DUMPS' }));
  } finally {
    removeIsolated(isolated);
  }
});

/** Deletes a `.seccomp-regression-*` copy in the package root; throws (and deletes nothing) for any other path. */
function removeIsolated(isolated: string) {
  if (dirname(isolated) !== packageRoot || !basename(isolated).startsWith('.seccomp-regression-'))
    throw new Error('Unexpected cleanup path');
  rmSync(isolated, { recursive: true, force: true });
}

it('requires browser seccomp even when the profile option is removed', () => {
  const config = renderCompose();
  const services = config.services as Record<string, Record<string, unknown>>;
  services.browser!.security_opt = ['no-new-privileges:true'];
  expect(checkProductConfig(config)).toContainEqual(
    expect.objectContaining({ service: 'browser', rule: 'BROWSER_SECCOMP' }),
  );
});
