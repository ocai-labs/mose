import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { inject } from 'vitest';
import { checkProductConfig, checkTestOverride, packageRoot, renderCompose } from '../src/config-check.ts';

// One Compose project (product + the checked test override) shared by the
// files, isolation and browser suites under `test:docker`. Each suite
// still runs alone with its own project when started by its own script.
declare module 'vitest' {
  export interface ProvidedContext {
    sharedStackProject?: string;
  }
}

export const testFiles = ['compose.yaml', 'compose.test.yaml'];
export const composeArgs = (project: string, files = testFiles) => [
  'compose',
  '-p',
  project,
  ...files.flatMap(file => ['-f', file]),
];
export const newProject = (prefix: string) => `${prefix}-${Date.now()}-${randomBytes(4).toString('hex')}`;
/** Project name of the stack started by the `test:docker` global setup, if any. */
export const sharedStack = () => inject('sharedStackProject');

function docker(args: string[], timeout = 60_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('docker', args, { cwd: packageRoot, timeout, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error)
        reject(
          Error(
            `Shared stack command failed (${error.code ?? 'unknown'}): docker ${args.slice(0, 6).join(' ')}\n${stderr.slice(-2000)}`,
          ),
        );
      else resolve(stdout.trim());
    });
  });
}
function buildRuntime(): Promise<void> {
  return new Promise((resolve, reject) =>
    execFile(process.execPath, ['scripts/build-runtime.mjs'], { cwd: packageRoot }, error =>
      error ? reject(Error('build-runtime failed')) : resolve(),
    ),
  );
}

export async function startStack(project: string) {
  await buildRuntime();
  const product = renderCompose(['compose.yaml'], project);
  const productViolations = checkProductConfig(product);
  const overrideViolations = checkTestOverride(product, renderCompose(testFiles, project));
  if (productViolations.length || overrideViolations.length) {
    throw Error(
      `Refusing to start: product ${JSON.stringify(productViolations)}, override ${JSON.stringify(overrideViolations)}`,
    );
  }
  await docker([...composeArgs(project), 'up', '-d', '--build', '--wait', '--wait-timeout', '90'], 240_000);
}

/** Always attempts removal, then fails if any labeled project resource remains. */
export async function stopStack(project: string) {
  const errors: unknown[] = [];
  try {
    await docker([...composeArgs(project), 'down', '-v', '--remove-orphans', '--rmi', 'local'], 120_000);
  } catch (error) {
    errors.push(error);
  }
  for (const args of [
    ['ps', '-a', '-q'],
    ['network', 'ls', '-q'],
    ['volume', 'ls', '-q'],
    ['image', 'ls', '-q'],
  ]) {
    try {
      if (await docker([...args, '--filter', `label=com.docker.compose.project=${project}`])) {
        errors.push(Error(`Shared stack cleanup left project resources: ${args.join(' ')}`));
      }
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw new AggregateError(errors, `Shared stack ${project} cleanup failed`);
  console.log(`Shared stack ${project}: containers, networks, volumes and local images removed`);
}

/** Vitest global setup for `test:docker`; its teardown runs after every suite, pass or fail. */
export default async function setup({ provide }: { provide: (key: 'sharedStackProject', value: string) => void }) {
  const project = newProject('test-docker');
  try {
    await startStack(project);
  } catch (error) {
    try {
      await stopStack(project);
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], 'Shared stack start failed; cleanup also failed (start error first)');
    }
    throw error;
  }
  provide('sharedStackProject', project);
  return () => stopStack(project);
}
