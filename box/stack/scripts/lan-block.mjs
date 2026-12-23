// Runs lan-block.sh (next to this file) in the Docker host's own network namespace (the VM under Docker Desktop)
// through a short-lived privileged container, the same way on Linux and Docker Desktop. The host does this on every
// start and refuses to start without it; the isolation tests use it too. Whoever calls it
// already drives that Docker daemon, so it needs no right the caller does not have.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** Pinned: this image runs privileged. */
export const LAN_BLOCK_IMAGE = 'alpine@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc';
const script = fileURLToPath(new URL('./lan-block.sh', import.meta.url));

export const dockerRun = (args, input) =>
  new Promise(done => {
    const child = spawn('docker', args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, MSYS_NO_PATHCONV: '1' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', chunk => {
      stderr = (stderr + chunk).slice(-4000);
    });
    const timer = setTimeout(() => child.kill(), 120_000);
    child.once('error', error => {
      clearTimeout(timer);
      done({ code: null, stdout, stderr: error.message });
    });
    child.once('close', code => {
      clearTimeout(timer);
      done({ code, stdout, stderr });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });

export function bridgeName(inspect) {
  const [id = '', option = ''] = inspect.trim().split('|');
  if (option && option !== '<no value>') return option;
  if (!/^[0-9a-f]{12,}$/.test(id)) throw new Error('Unexpected docker network inspect output');
  return `br-${id.slice(0, 12)}`;
}

async function bridges(networks, run) {
  const names = [];
  for (const network of networks) {
    const inspect = await run([
      'network',
      'inspect',
      network,
      '--format',
      '{{.Id}}|{{index .Options "com.docker.network.bridge.name"}}',
    ]);
    if (inspect.code !== 0) throw new Error(`network ${network} not found`);
    names.push(bridgeName(inspect.stdout));
  }
  return names;
}

async function runScript(args, run, expect) {
  const result = await run(
    [
      'run',
      '--rm',
      '-i',
      '--privileged',
      '--pid=host',
      '--network',
      'none',
      LAN_BLOCK_IMAGE,
      'nsenter',
      '-t',
      '1',
      '-m',
      '-u',
      '-n',
      '-i',
      'sh',
      '-s',
      '--',
      ...args,
    ],
    readFileSync(script, 'utf8').replaceAll('\r\n', '\n'),
  );
  if (result.code !== 0 || !result.stdout.includes(expect))
    throw new Error(`lan-block.sh failed (${result.code}): ${result.stderr.trim().split('\n').slice(-2).join(' | ')}`);
}

/**
 * The one LAN exception the box may get later: LM Studio's server on the Docker host, TCP port 1234. OFF: nothing
 * passes `lmStudioOnDockerHost: true`. Verify the path before turning it on (see the
 * note in lan-block.sh).
 */
export const LM_STUDIO_PORT = 1234;

export async function applyLanBlock(networks, run = dockerRun, { lmStudioOnDockerHost = false } = {}) {
  const names = await bridges(networks, run);
  await runScript([...(lmStudioOnDockerHost === true ? ['--allow-lm-studio'] : []), ...names], run, 'lan-block ok');
  return names;
}

export async function removeLanBlock(networks, run = dockerRun) {
  const names = await bridges(networks, run);
  await runScript(['--remove', ...names], run, 'lan-block removed');
  return names;
}
