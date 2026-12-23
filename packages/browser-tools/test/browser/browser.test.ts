import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createReadStream, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, expect, it } from 'vitest';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../../', import.meta.url));
const stackRoot = resolve(root, '../../box/stack');
const project = `test-browser-${Date.now()}-${randomBytes(4).toString('hex')}`;
const runtime = resolve(root, 'test/browser', `.runtime-${project}`);
const compose = [
  'compose',
  '-p',
  project,
  '--project-directory',
  stackRoot,
  '-f',
  resolve(stackRoot, 'compose.yaml'),
  '-f',
  resolve(stackRoot, 'compose.test.yaml'),
  '-f',
  resolve(root, 'test/browser/compose.browser.yaml'),
];
async function docker(args: string[], timeout = 60_000) {
  const { stdout } = await exec('docker', args, { cwd: stackRoot, timeout, maxBuffer: 8 * 1024 * 1024 });
  return stdout.trim();
}
// Docker Desktop's archive-copy API does not reliably see tmpfs destinations.
// Stream into an exec process instead; source is trusted test code/package files.
async function pipeToDocker(file: string, args: string[]) {
  await new Promise<void>((resolve, reject) => {
    const child = spawn('docker', args, { cwd: stackRoot, stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
    let error = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('Docker fixture copy timeout'));
    }, 30_000);
    child.stderr.on('data', chunk => {
      error += chunk;
    });
    child.on('error', reject);
    child.on('close', code => {
      clearTimeout(timer);
      code === 0 ? resolve() : reject(new Error(`Docker fixture copy failed: ${error}`));
    });
    child.stdin.on('error', reject);
    createReadStream(file).on('error', reject).pipe(child.stdin);
  });
}
const copy = (file: string, container: string, destination: string) =>
  pipeToDocker(file, [
    'exec',
    '-i',
    container,
    'node',
    '--input-type=module',
    '-e',
    `import {createWriteStream} from 'node:fs'; import {pipeline} from 'node:stream/promises'; await pipeline(process.stdin,createWriteStream(${JSON.stringify(destination)}));`,
  ]);
let agentId = '';
let fixtureId = '';
beforeAll(async () => {
  // The stack build generates only synthetic fixture material, no real keys.
  await exec(process.execPath, ['scripts/build-runtime.mjs'], { cwd: stackRoot, timeout: 30_000 });
  const require = createRequire(import.meta.url);
  const viteRequire = createRequire(require.resolve('vitest'));
  const { build } = await import(pathToFileURL(viteRequire.resolve('vite')).href);
  mkdirSync(runtime, { recursive: true });
  await build({
    root,
    configFile: false,
    logLevel: 'error',
    build: {
      target: 'node22',
      outDir: runtime,
      lib: {
        entry: {
          runner: resolve(root, 'test/browser/runner.ts'),
          'runner-spa': resolve(root, 'test/browser/runner-spa.ts'),
        },
        formats: ['es'],
        fileName: (_format: string, name: string) => `${name}.mjs`,
      },
      rolldownOptions: {
        platform: 'node',
        external: ['playwright-core', /^node:/],
        output: { chunkFileNames: '[name]-[hash].mjs' },
      },
    },
  });
  await docker(['volume', 'create', 'mose-work']);
  await docker(
    [
      ...compose,
      'up',
      '-d',
      '--build',
      '--wait',
      '--wait-timeout',
      '120',
      'agent-core',
      'desktop',
      'fixture-fake-internet',
    ],
    400_000,
  );
  agentId = await docker([...compose, 'ps', '-q', 'agent-core']);
  fixtureId = await docker([...compose, 'ps', '-q', 'fixture-fake-internet']);
  await docker(['exec', agentId, 'mkdir', '-p', '/tmp/browser-test/node_modules/playwright-core']);
  for (const runner of await readdir(runtime))
    if (runner.endsWith('.mjs')) await copy(resolve(runtime, runner), agentId, `/tmp/browser-test/${runner}`);
  const playwright = dirname(realpathSync(require.resolve('playwright-core/package.json')));
  await exec(
    'tar',
    [
      '-chf',
      'playwright.tar',
      '-C',
      playwright.replaceAll('\\', '/'),
      'package.json',
      'browsers.json',
      'index.js',
      'index.mjs',
      'lib',
    ],
    { cwd: runtime, timeout: 30_000 },
  );
  await pipeToDocker(resolve(runtime, 'playwright.tar'), [
    'exec',
    '-i',
    agentId,
    'tar',
    '-xf',
    '-',
    '-C',
    '/tmp/browser-test/node_modules/playwright-core',
  ]);
  await copy(resolve(root, 'test/browser/fixture.mjs'), fixtureId, '/tmp/test-fixture.mjs');
  await docker(['exec', '-d', fixtureId, 'node', '/tmp/test-fixture.mjs']);
  // Wait on fixture-local loopback only; tests never request a live website.
  await docker([
    'exec',
    fixtureId,
    'node',
    '--input-type=module',
    '-e',
    `for(let i=0;;i++){try{if((await fetch('http://127.0.0.1:8081/')).ok)break;}catch{} if(i>50)throw Error('fixture startup');await new Promise(r=>setTimeout(r,100));}`,
  ]);
}, 450_000);

afterAll(async () => {
  try {
    await docker([...compose, 'down', '-v', '--remove-orphans', '--rmi', 'local'], 120_000);
    for (const args of [
      ['ps', '-a', '-q'],
      ['network', 'ls', '-q'],
      ['volume', 'ls', '-q'],
    ]) {
      expect(await docker([...args, '--filter', `label=com.docker.compose.project=${project}`])).toBe('');
    }
  } finally {
    removeRuntime();
  }
}, 150_000);

/** Deletes the generated runtime directory; throws (and deletes nothing) for any other path. */
function removeRuntime() {
  // Resolved target is always our generated child of the assigned test directory.
  if (dirname(runtime) !== resolve(root, 'test/browser')) throw new Error('Unsafe runtime cleanup path');
  rmSync(runtime, { recursive: true, force: true });
}

it('uses CDP in agent-core, fixture-only actions, and shares the console browser', async () => {
  try {
    expect(await docker(['exec', agentId, 'node', '/tmp/browser-test/runner.mjs'], 90_000)).toContain(
      'BROWSER_FIXTURE_PASS',
    );
  } finally {
    console.log(
      'agent-core cgroup memory:',
      await docker([
        'exec',
        agentId,
        'node',
        '--input-type=module',
        '-e',
        `import {readFileSync} from 'node:fs'; console.log(JSON.stringify({peakBytes:readFileSync('/sys/fs/cgroup/memory.peak','utf8').trim(),events:readFileSync('/sys/fs/cgroup/memory.events','utf8').trim()}));`,
      ]),
    );
  }
}, 100_000);

it('runs the bundled browser-tools NDJSON process against the visible fixture browser', async () => {
  const url = 'http://fixture-fake-internet:8081/form';
  const messages = await new Promise<Record<string, any>[]>((resolve, reject) => {
    const child = spawn('docker', [...compose, 'exec', '-T', 'agent-core', 'node', '/app/browser-tools.mjs'], {
      cwd: stackRoot,
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const received: Record<string, any>[] = [];
    let buffer = '';
    let bytes = 0;
    let sent = false;
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('Browser tools fixture timeout'));
    }, 45_000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > 8 * 1024 * 1024) {
        child.kill();
        reject(new Error('Browser tools fixture output too large'));
        return;
      }
      buffer += chunk;
      for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        let message: Record<string, any>;
        try {
          message = JSON.parse(line) as Record<string, any>;
        } catch {
          child.kill();
          reject(new Error('Malformed browser tools fixture output'));
          return;
        }
        received.push(message);
        if (message.t === 'ready' && !sent) {
          sent = true;
          child.stdin.end(
            [
              { t: 'call', id: 1, tool: 'browser_navigate', args: { url } },
              { t: 'call', id: 2, tool: 'browser_read_page', args: { url } },
            ]
              .map(call => `${JSON.stringify(call)}\n`)
              .join(''),
          );
        }
      }
    });
    child.on('error', reject);
    child.stdin.on('error', reject);
    child.on('close', code => {
      clearTimeout(timer);
      code === 0 ? resolve(received) : reject(new Error(`Browser tools fixture exited ${code}`));
    });
  });
  expect(messages.map(message => message.t)).toEqual(['ready', 'result', 'result']);
  expect(messages[0]!.tools).toHaveLength(12);
  expect(messages[1]).toMatchObject({ id: 1, success: true });
  expect(messages[2]).toMatchObject({ id: 2, success: true, content: [{ type: 'text' }] });
  expect(JSON.parse(messages[2]!.content[0].text).text).toMatch(/Local browser fixture/);
}, 60_000);

it('keeps element ids across in-place URL changes and re-renders, coerces string args, and finishes replaced navigations', async () => {
  // The runner reports every case before failing, so a regression shows all affected cases at once.
  const output = await docker(['exec', agentId, 'node', '/tmp/browser-test/runner-spa.mjs'], 120_000).catch(
    (error: { stdout?: string; message: string }) => error.stdout ?? error.message,
  );
  console.log(output);
  expect(output).toContain('SPA_PASS');
}, 150_000);

it('keeps the same bundled runner alive across browser downtime and invalidates its old element ids', async () => {
  const url = 'http://fixture-fake-internet:8081/form';
  const child = spawn('docker', [...compose, 'exec', '-T', 'agent-core', 'node', '/app/browser-tools.mjs'], {
    cwd: stackRoot,
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
  const messages: Record<string, any>[] = [];
  let buffer = '';
  let failure: Error | undefined;
  let exited = false;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    if (buffer.length > 1024 * 1024) {
      failure = new Error('Reconnect fixture output too large');
      child.kill();
      return;
    }
    for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      try {
        messages.push(JSON.parse(line) as Record<string, any>);
      } catch {
        failure = new Error('Malformed reconnect fixture output');
        child.kill();
      }
    }
  });
  child.on('error', error => {
    failure = error;
  });
  child.stdin.on('error', error => {
    failure = error;
  });
  const exit = new Promise<number | null>(resolve =>
    child.on('close', code => {
      exited = true;
      resolve(code);
    }),
  );
  async function waitFor(predicate: (message: Record<string, any>) => boolean, timeout = 15_000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (failure) throw failure;
      const message = messages.find(predicate);
      if (message) return message;
      if (exited) throw new Error('Reconnect fixture runner exited early');
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error('Reconnect fixture call timed out');
  }
  async function call(id: number, tool: string, args: Record<string, unknown> = { url }, timeout?: number) {
    child.stdin.write(`${JSON.stringify({ t: 'call', id, tool, args })}\n`);
    return waitFor(message => message.t === 'result' && message.id === id, timeout);
  }
  try {
    await waitFor(message => message.t === 'ready');
    expect(await call(1, 'browser_navigate')).toMatchObject({ success: true });
    const snapshot = await call(2, 'browser_snapshot');
    expect(snapshot.success).toBe(true);
    const oldId = JSON.parse(snapshot.content[0].text).elements[0].id as string;
    await docker([...compose, 'stop', 'desktop'], 60_000);
    const unavailable = await call(3, 'browser_read_page', { url }, 7000);
    expect(unavailable).toMatchObject({
      success: false,
      content: [{ type: 'text', text: expect.stringContaining('Browser unavailable') }],
    });
    expect(unavailable).not.toHaveProperty('needsUser');
    await docker([...compose, 'start', '--wait', '--wait-timeout', '90', 'desktop'], 120_000);
    const stale = await call(4, 'browser_click', { url, element: oldId });
    expect(stale).toMatchObject({
      success: false,
      content: [{ type: 'text', text: expect.stringContaining('previous element ids are invalid') }],
    });
    expect(stale).not.toHaveProperty('needsUser');
    expect(await call(5, 'browser_navigate')).toMatchObject({ success: true });
    const fresh = await call(6, 'browser_snapshot');
    expect(fresh.success).toBe(true);
    const elements = JSON.parse(fresh.content[0].text).elements as { id: string; name: string }[];
    expect(elements.every(element => element.id !== oldId)).toBe(true);
    const button = elements.find(element => element.name === 'Click fixture');
    expect(button).toBeDefined();
    expect(await call(7, 'browser_click', { url, element: button!.id })).toMatchObject({ success: true });
    const read = await call(8, 'browser_read_page');
    expect(read.success).toBe(true);
    expect(JSON.parse(read.content[0].text).text).toContain('Clicked');
    expect(messages.filter(message => message.t === 'ready')).toHaveLength(1);
    child.stdin.end();
    await waitFor(() => exited);
    expect(await exit).toBe(0);
  } finally {
    if (!exited) {
      child.kill();
      await exit;
    }
  }
}, 180_000);
