import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const repositoryRoot = fileURLToPath(new URL('../../../', import.meta.url));
const stackDir = 'box/stack';
const browserToolsDir = 'packages/browser-tools';
export const runtimeInputPaths = [
  `${stackDir}/src`,
  `${browserToolsDir}/src`,
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'tsconfig.base.json',
  ...[stackDir, browserToolsDir].flatMap(dir => [`${dir}/package.json`, `${dir}/tsconfig.json`]),
  `${stackDir}/scripts/build-runtime.mjs`,
  `${stackDir}/scripts/runtime-build.mjs`,
];

// Hash a conservative superset of bundle inputs, including dependency/toolchain pins and the build recipe.
// Sorted relative paths + byte lengths + bytes detect edits/additions/deletions without Git, Vite or mtimes.
// Tests, generated output and host-only code are excluded; unrelated lockfile changes can require a rebuild.
export function expectedRuntimeHash(root = repositoryRoot) {
  const files = [];
  function visit(path) {
    for (const entry of readdirSync(resolve(root, path), { withFileTypes: true })) {
      const child = `${path}/${entry.name}`;
      if (entry.isDirectory()) visit(child);
      else files.push(child);
    }
  }
  for (const path of runtimeInputPaths) {
    if (path.endsWith('/src')) visit(path);
    else files.push(path);
  }
  const hash = createHash('sha256');
  for (const path of files.sort()) {
    const bytes = readFileSync(resolve(root, path));
    hash.update(`${path}\0${bytes.length}\0`).update(bytes);
  }
  return hash.digest('hex');
}

export function compareRuntimeBuild(expected, text) {
  if (text === undefined) return 'missing or unreadable /app/build-info.json';
  let info;
  try {
    info = JSON.parse(text);
  } catch {
    return 'invalid /app/build-info.json';
  }
  if (!info || typeof info.hash !== 'string' || !/^[a-f0-9]{64}$/.test(info.hash)) return 'invalid build hash';
  return info.hash === expected ? undefined : `expected ${expected}, running ${info.hash}`;
}

const exec = promisify(execFile);
const capture = async (command, args, cwd) =>
  (
    await exec(command, args, {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10_000,
      maxBuffer: 1024 * 1024,
    })
  ).stdout;
const bundledServices = ['agent-core', 'fixture-fake-internet'];

export async function checkRuntimeBuilds({
  project,
  cwd,
  allowStale = false,
  expectedHash = expectedRuntimeHash(),
  run = capture,
  log = console.log,
}) {
  // Use Compose's project/service labels directly; invoking the Compose plugin adds seconds on Windows.
  let listing;
  try {
    listing = await run(
      'docker',
      [
        'ps',
        '--filter',
        `label=com.docker.compose.project=${project}`,
        '--filter',
        'status=running',
        '--filter',
        'label=com.docker.compose.oneoff=False',
        '--format',
        '{{.ID}} {{.Label "com.docker.compose.service"}}',
      ],
      cwd,
    );
  } catch {
    throw Error(
      'Could not check container code versions or list running Compose services. Check Docker and the Compose project.',
    );
  }
  const containers = listing
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(line => {
      const [id, service] = line.trim().split(/\s+/);
      return { id, service };
    })
    .filter(({ service }) => bundledServices.includes(service));
  const stale = (
    await Promise.all(
      containers.map(async ({ id, service }) => {
        let text;
        try {
          text = await run('docker', ['exec', id, 'cat', '/app/build-info.json'], cwd);
        } catch {
          /* Old images have no build metadata. */
        }
        const reason = compareRuntimeBuild(expectedHash, text);
        return reason ? `${service} (${id}): ${reason}` : undefined;
      }),
    )
  ).filter(Boolean);
  if (!containers.some(({ service }) => service === 'agent-core'))
    stale.unshift('agent-core: container is not running');
  if (!stale.length) return;
  const message = `Container code is older than the source. Run build-runtime.mjs, then rebuild the box (up --build).\nStale runtime bundle: ${stale.join('; ')}. Rebuild/recreate containers, or pass allowStale to override.`;
  if (!allowStale) throw Error(message);
  log(`[allow-stale] ${message}`);
}
