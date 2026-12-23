import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  checkProductConfig,
  checkTestOverride,
  packageRoot,
  renderCompose,
  type Violation,
} from '../../src/config-check.ts';

interface Fixture {
  file: string;
  rule: string;
  service: string;
  override?: boolean;
}
type Rendered = { config: ReturnType<typeof renderCompose> } | { violations: Violation[] } | { error: string };
const fixtureRoot = resolve(packageRoot, 'test/config/fixtures');
const fixtures = JSON.parse(readFileSync(resolve(fixtureRoot, 'manifest.json'), 'utf8')) as Fixture[];
const fixtureFiles = (fixture: Fixture) => [
  'compose.yaml',
  ...(fixture.override ? ['compose.test.yaml'] : []),
  `test/config/fixtures/${fixture.file}`,
];
let product: ReturnType<typeof renderCompose>;
let rendered: Rendered[];

/** Each fixture is still one complete renderCompose call; up to `concurrency` run at once. */
async function renderAll(jobs: string[][], concurrency = 8): Promise<Rendered[]> {
  const results: Rendered[] = new Array(jobs.length);
  const workers = Array.from(
    { length: Math.min(concurrency, jobs.length) },
    () => new Worker(new URL('./render-worker.mjs', import.meta.url)),
  );
  let next = 0;
  try {
    await Promise.all(
      workers.map(
        worker =>
          new Promise<void>((resolve, reject) => {
            const take = () => {
              if (next >= jobs.length) {
                resolve();
                return;
              }
              const index = next++;
              worker.postMessage({ index, files: jobs[index] });
            };
            worker.on('message', ({ index, result }: { index: number; result: Rendered }) => {
              results[index] = result;
              take();
            });
            worker.on('error', reject);
            worker.on('exit', code => reject(Error(`Render worker exited (${code}) before finishing`)));
            take();
          }),
      ),
    );
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()));
  }
  return results;
}

beforeAll(async () => {
  execFileSync(process.execPath, ['scripts/build-runtime.mjs'], { cwd: packageRoot, stdio: 'pipe' });
  product = renderCompose();
  rendered = await renderAll(fixtures.map(fixtureFiles));
}, 180_000);

describe('normalized product configuration', () => {
  it('has exactly the four product services and zero violations, without loading any test override', () => {
    expect(Object.keys(product.services as object).sort()).toEqual(['agent-core', 'browser', 'files', 'work']);
    expect(checkProductConfig(product)).toEqual([]);
  });
  it('gives agent-core room for the console, the host attaches, and the browser-tools runner', () => {
    const services = product.services as Record<string, Record<string, unknown>>;
    expect(Number(services['agent-core']!.pids_limit)).toBe(128);
  });
  it('caps the browser at its measured Chromium-only limits', () => {
    const browser = (product.services as Record<string, Record<string, unknown>>).browser!;
    expect([Number(browser.pids_limit), Number(browser.mem_limit), Number(browser.cpus)]).toEqual([
      1024,
      3 * 1024 ** 3,
      2,
    ]);
  });
  it('gives the work container its own limits, the work volume, an exec /tmp and a network of its own', () => {
    const work = (product.services as Record<string, Record<string, any>>).work!;
    expect([Number(work.pids_limit), Number(work.mem_limit), Number(work.cpus)]).toEqual([256, 2 * 1024 ** 3, 2]);
    expect(work.user).toBe('1000:1000');
    expect(work.read_only).toBe(true);
    expect(work.cap_drop).toEqual(['ALL']);
    expect(work.security_opt).toEqual(['no-new-privileges:true']);
    expect(work.tmpfs).toEqual(['/tmp:rw,exec,nosuid,nodev,size=1g,mode=1777']);
    expect(work.volumes).toEqual([expect.objectContaining({ type: 'volume', source: 'work', target: '/work' })]);
    expect(Object.keys(work.networks)).toEqual(['work-net']);
    expect(work.environment).toBeUndefined();
    const networks = product.networks as Record<string, Record<string, unknown>>;
    expect(networks['work-net']!.internal).not.toBe(true);
    expect(networks['work-net']!.enable_ipv6).toBe(false);
  });
  it('gives the browser its policy read-only, and only the files service may write it', () => {
    const services = product.services as Record<string, Record<string, any>>;
    expect(services.browser!.volumes).toContainEqual(
      expect.objectContaining({ type: 'volume', source: 'browser-policy', target: '/opt/box/policy', read_only: true }),
    );
    expect(services.files!.volumes).toContainEqual(
      expect.objectContaining({ type: 'volume', source: 'browser-policy', target: '/policy' }),
    );
    expect(services.browser!.read_only).toBe(true);
    expect([
      Number(services.browser!.pids_limit),
      Number(services.browser!.mem_limit),
      Number(services.browser!.cpus),
    ]).toEqual([1024, 3 * 1024 ** 3, 2]);
    for (const name of ['agent-core', 'work'])
      expect(JSON.stringify(services[name]!.volumes ?? [])).not.toContain('browser-policy');
  });
  it('accepts limits at the CPU, memory, and PID maxima', () => {
    const bounded = structuredClone(product);
    const core = (bounded.services as Record<string, Record<string, unknown>>)['agent-core']!;
    Object.assign(core, { cpus: 2, mem_limit: 2 * 1024 ** 3, pids_limit: 1024 });
    expect(checkProductConfig(bounded)).toEqual([]);
  });
  it('accepts the additive test-only override separately', () => {
    const merged = renderCompose(['compose.yaml', 'compose.test.yaml']);
    expect(checkTestOverride(product, merged)).toEqual([]);
    // The merged test config itself is never accepted as the product.
    expect(checkProductConfig(merged)).toEqual(
      expect.arrayContaining([expect.objectContaining({ rule: 'SERVICE_SET' })]),
    );
  });
  it('covers every checked-in unsafe Compose fixture exactly once', () => {
    expect(fixtures.map(fixture => fixture.file).sort()).toEqual(
      readdirSync(fixtureRoot)
        .filter(file => file.endsWith('.yaml'))
        .sort(),
    );
    expect(new Set(fixtures.map(fixture => fixture.file)).size).toBe(fixtures.length);
  });
  it.each(fixtures)('rejects $file with $rule on $service', fixture => {
    // Rendered in beforeAll; a ComposeSourceError arrives as its violations, any other
    // rendering failure fails this fixture exactly as a direct renderCompose call would.
    const outcome = rendered[fixtures.findIndex(entry => entry.file === fixture.file)]!;
    expect(outcome, 'fixture was rendered').toBeDefined();
    if ('error' in outcome) throw Error(outcome.error);
    const violations =
      'violations' in outcome
        ? outcome.violations
        : fixture.override
          ? checkTestOverride(product, outcome.config)
          : checkProductConfig(outcome.config);
    expect(violations).toEqual(
      expect.arrayContaining([expect.objectContaining({ service: fixture.service, rule: fixture.rule })]),
    );
    // Diagnostics identify the rule and service without echoing secret-bearing values.
    expect(JSON.stringify(violations)).not.toContain('synthetic-do-not-print');
  });
});

describe('browser image', () => {
  const dockerfile = () => readFileSync(resolve(packageRoot, 'docker/Dockerfile.browser'), 'utf8');
  it('installs the fixed managed Chromium policy and only a link to the host-written one', () => {
    expect(dockerfile()).toMatch(
      /^COPY docker\/browser\/chromium-policy\.json \/etc\/chromium\/policies\/managed\/box\.json$/m,
    );
    // The second file is a link into the browser-policy volume, which the browser mounts read-only.
    expect(dockerfile()).toMatch(
      /ln -s \/opt\/box\/policy\/user\.json \/etc\/chromium\/policies\/managed\/user\.json$/m,
    );
    expect(dockerfile().match(/\/etc\/chromium\/policies\//g)).toHaveLength(2);
    expect(JSON.parse(readFileSync(resolve(packageRoot, 'docker/browser/chromium-policy.json'), 'utf8'))).toEqual({
      BrowserSignin: 0,
      SyncDisabled: true,
      RestoreOnStartup: 1,
    });
  });
  it('carries Xvnc and Chromium only: no desktop, window manager, terminal or desktop tools', () => {
    const packages = /apt-get install[^&]*/.exec(dockerfile())![0];
    for (const name of ['xfce', 'xfwm', 'thunar', 'terminal', 'xdotool', 'at-spi', 'scrot', 'python3', 'dbus'])
      expect(packages).not.toContain(name);
    for (const name of ['chromium', 'tigervnc-standalone-server', 'tigervnc-tools', 'tini'])
      expect(packages).toContain(name);
  });
});
