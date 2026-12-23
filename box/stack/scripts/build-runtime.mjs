import { cp, mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expectedRuntimeHash } from './runtime-build.mjs';

const require = createRequire(import.meta.resolve('vitest'));
const { build } = await import(pathToFileURL(require.resolve('vite')).href);
export async function buildRuntime() {
  const hash = expectedRuntimeHash();
  const browserEntry = fileURLToPath(
    new URL('../../../packages/browser-tools/src/browser/runner-entry.ts', import.meta.url),
  );
  await build({
    configFile: false,
    root: fileURLToPath(new URL('../', import.meta.url)),
    logLevel: 'error',
    build: {
      target: 'node22',
      outDir: 'docker/generated',
      emptyOutDir: true,
      minify: false,
      lib: {
        entry: {
          fixture: 'src/fixture.ts',
          console: 'src/console.ts',
          attach: 'src/attach.ts',
          reap: 'src/reap.ts',
          'browser-tools': browserEntry,
        },
        formats: ['es'],
        fileName: (_format, name) => `${name}.mjs`,
      },
      rolldownOptions: {
        platform: 'node',
        external: [/^node:/, 'playwright-core'],
        output: { chunkFileNames: '[name]-[hash].mjs' },
      },
    },
  });
  const browserRequire = createRequire(browserEntry);
  const packageDir = fileURLToPath(
    new URL('./', pathToFileURL(browserRequire.resolve('playwright-core/package.json'))),
  );
  const destination = fileURLToPath(new URL('../docker/generated/node_modules/playwright-core', import.meta.url));
  await mkdir(destination, { recursive: true });
  await cp(packageDir, destination, { recursive: true });
  if (expectedRuntimeHash() !== hash)
    throw Error('Runtime inputs changed during build; rerun scripts/build-runtime.mjs.');
  await writeFile(
    new URL('../docker/generated/build-info.json', import.meta.url),
    `${JSON.stringify({ hash, builtAt: new Date().toISOString() })}\n`,
  );
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await buildRuntime();
