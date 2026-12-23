import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

export const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const browserSeccompHash = '5e9c90c7031402d918079bf2beb335a09c00e8ed9bb756cdf9fcb9226d8f1a18';
export function isBrowserSeccompContent(content: Uint8Array): boolean {
  return createHash('sha256').update(content).digest('hex') === browserSeccompHash;
}
function browserSeccompIntact(): boolean {
  try {
    return isBrowserSeccompContent(readFileSync(resolve(packageRoot, 'docker/seccomp-browser.json')));
  } catch {
    return false;
  }
}
type ObjectMap = Record<string, unknown>;
export interface Violation {
  service: string;
  rule: string;
  message: string;
}

export class ComposeSourceError extends Error {
  readonly violations: Violation[];
  constructor(violations: Violation[]) {
    super('Compose source validation failed; configuration was not accepted.');
    this.violations = violations;
  }
}

/** Deliberately conservative: even escaped dollars and commented-out dynamic config are forbidden. */
export function checkComposeSource(source: string): Violation[] {
  const violations: Violation[] = [];
  if (source.includes('$'))
    violations.push({
      service: '$source',
      rule: 'COMPOSE_INTERPOLATION',
      message: 'Compose sources must not contain dollar interpolation or escapes.',
    });
  if (/(?:^|[\s,{])(?:env_file|'env_file'|"env_file")\s*:/m.test(source)) {
    violations.push({ service: '$source', rule: 'ENV_FILE', message: 'Compose env_file keys are forbidden.' });
  }
  return violations;
}

export const networkMatrix: Record<string, readonly string[]> = {
  'agent-core': ['browser-net'],
  browser: ['browser-net', 'outside'],
  // The host's file service: no network at all, reached only through `docker compose exec`.
  files: [],
  // The model's command line: the internet on a network of its own, never browser-net.
  work: ['work-net'],
};
/** The networks that reach the internet; the host's LAN block covers them (and browser-net). */
export const internetNetworks: readonly string[] = ['outside', 'work-net'];
/** Every network of the box. The host puts its LAN block on each one before the box starts (apps/host/src/box). */
export const boxNetworks: readonly string[] = [...new Set(Object.values(networkMatrix).flat())];
/** Services that must run with `network_mode: none`; every other service must not set a network mode. */
const offline: readonly string[] = ['files'];
/** Where a service mounts a volume; readOnly: it must mount it read-only. */
interface VolumeMount {
  target: string;
  readOnly?: true;
}
/**
 * Every volume is project-scoped (`mose-box_<name>`): the box shares none with anything outside it. mounts: each
 * service that mounts it, and where.
 */
export const volumeOwners: Record<string, { mounts: Readonly<Record<string, VolumeMount>>; external?: string }> = {
  'browser-home': { mounts: { browser: { target: '/home/agent' } } },
  work: { mounts: { files: { target: '/work' }, work: { target: '/work' } } },
  // The browser's second managed policy (search engine, home page; docker/policy.mjs): the host writes it through the
  // files service, and Chromium only reads it.
  'browser-policy': {
    mounts: { files: { target: '/policy' }, browser: { target: '/opt/box/policy', readOnly: true } },
  },
};
const listenerAliases: Record<string, Record<string, string>> = {
  browser: { 'browser-net': 'browser-cdp' },
};
/** Chromium keeps its shared memory in /tmp (--disable-dev-shm-usage), so the browser's is larger; still noexec. */
const browserTmpfs = ['rw', 'noexec', 'nosuid', 'nodev', 'size=512m', 'mode=1777'];
/** The work container's /tmp allows exec (pip builds run from it) and holds a build's unpacked packages. */
const workTmpfs = ['rw', 'exec', 'nosuid', 'nodev', 'size=1g', 'mode=1777'];
/** Maxima: the browser's are its compose.yaml limits, measured for Chromium alone; the work container's are its own
 * compose.yaml limits; every other service's are general. */
const limits = (service: 'browser' | 'work' | 'other') =>
  service === 'browser'
    ? { pids: 1024, memory: 3 * 1024 ** 3, cpus: 2 }
    : service === 'work'
      ? { pids: 256, memory: 2 * 1024 ** 3, cpus: 2 }
      : { pids: 1024, memory: 2 * 1024 ** 3, cpus: 2 };
const object = (value: unknown): ObjectMap =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as ObjectMap) : {};
const array = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const keys = (value: unknown) => Object.keys(object(value));
const sameSet = (a: readonly unknown[], b: readonly unknown[]) => isDeepStrictEqual([...a].sort(), [...b].sort());
const positive = (value: unknown) =>
  (typeof value === 'number' || typeof value === 'string') && Number.isFinite(Number(value)) && Number(value) > 0;
const positiveDuration = (value: unknown) =>
  typeof value === 'string' && /^(?:\d+(?:\.\d+)?(?:h|m|s|ms|us|ns))+$/.test(value) && /[1-9]/.test(value);
const present = (value: unknown) =>
  value !== undefined && value !== null && value !== false && !(Array.isArray(value) && value.length === 0);

/** Always explicit files, never an implicit compose.override.yaml or COMPOSE_FILE. No daemon needed. */
export function renderCompose(files = ['compose.yaml'], project = 'test-config'): ObjectMap {
  const args = [
    'compose',
    '--project-name',
    project,
    '--project-directory',
    packageRoot,
    ...files.flatMap(file => ['-f', resolve(packageRoot, file)]),
    'config',
    '--format',
    'json',
  ];
  try {
    const sourceViolations = files.flatMap(file =>
      checkComposeSource(readFileSync(resolve(packageRoot, file), 'utf8')),
    );
    if (sourceViolations.length) throw new ComposeSourceError(sourceViolations);
    const render = (flags: string[], renderArgs = args, input?: string) =>
      object(
        JSON.parse(
          execFileSync('docker', [...renderArgs, ...flags], {
            cwd: packageRoot,
            encoding: 'utf8',
            timeout: 30_000,
            stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
            input,
          }),
        ),
      );
    // Preserve env_file before Compose can read it or drop optional missing files. This also
    // catches YAML-escaped keys and aliases that a textual source scan might not recognize.
    const literal = render(['--no-interpolate', '--no-env-resolution']);
    const hasEnvFile = (value: unknown): boolean =>
      Array.isArray(value)
        ? value.some(hasEnvFile)
        : Object.entries(object(value)).some(([key, child]) => key === 'env_file' || hasEnvFile(child));
    if (hasEnvFile(literal))
      throw new ComposeSourceError([
        { service: '$source', rule: 'ENV_FILE', message: 'Compose env_file keys are forbidden.' },
      ]);
    if (JSON.stringify(literal).includes('$'))
      throw new ComposeSourceError([
        {
          service: '$source',
          rule: 'COMPOSE_INTERPOLATION',
          message: 'Parsed Compose sources must not contain dollar interpolation or escapes.',
        },
      ]);
    // --no-interpolate also skips some Compose type/default normalization (e.g. 64m
    // versus 67108864). Normalize the now-static literal JSON using Compose itself.
    const normalizedLiteral = render(
      ['--no-env-resolution'],
      [
        'compose',
        '--project-name',
        project,
        '--project-directory',
        packageRoot,
        '-f',
        '-',
        'config',
        '--format',
        'json',
      ],
      JSON.stringify(literal),
    );
    const normal = render([]);
    if (!isDeepStrictEqual(normalizedLiteral, normal))
      throw new ComposeSourceError([
        {
          service: '$source',
          rule: 'COMPOSE_INTERPOLATION',
          message: 'Literal and normal Compose renders must be identical.',
        },
      ]);
    return normal;
  } catch (error) {
    if (error instanceof ComposeSourceError) throw error;
    // Never echo rendered configuration or command output that could contain a credential.
    throw new Error('Compose configuration rendering failed; validation did not pass.');
  }
}

/** Fail closed: additional configuration surfaces require explicit policy and regression fixtures. */
export function checkProductConfig(input: unknown): Violation[] {
  const config = object(input);
  const violations: Violation[] = [];
  const add = (service: string, rule: string, message: string) => violations.push({ service, rule, message });
  const services = object(config.services);
  if (!sameSet(keys(services), keys(networkMatrix)))
    add('$project', 'SERVICE_SET', 'Exactly the product services are required.');
  for (const [name, service] of Object.entries(services)) checkService(name, object(service), false, add);

  if (!sameSet(keys(config.networks), boxNetworks)) add('$networks', 'NETWORK_SET', 'Networks must match the reviewed set.');
  for (const [name, value] of Object.entries(object(config.networks))) {
    const network = object(value);
    if (network.enable_ipv6 !== false) add(`network:${name}`, 'IPV6_DISABLED', 'IPv6 must be explicitly disabled.');
    const internet = internetNetworks.includes(name);
    if ((!internet && network.internal !== true) || (internet && network.internal === true)) {
      add(`network:${name}`, 'NETWORK_INTERNAL', 'Only outside and work-net may be non-internal.');
    }
    if (
      network.name !== `${config.name}_${name}` ||
      present(network.external) ||
      (network.driver !== undefined && network.driver !== 'bridge') ||
      keys(network.driver_opts).length ||
      keys(network.ipam).length ||
      keys(network).some(key => !['name', 'internal', 'enable_ipv6', 'driver', 'ipam'].includes(key))
    ) {
      add(
        `network:${name}`,
        'NETWORK_ISOLATION',
        'Use project-scoped bridge networks without custom routing or driver options.',
      );
    }
  }
  if (!sameSet(keys(config.volumes), keys(volumeOwners)))
    add('$volumes', 'VOLUME_SET', 'Exactly the owned volumes are required.');
  for (const [name, value] of Object.entries(object(config.volumes))) {
    const volume = object(value);
    const external = volumeOwners[name]?.external;
    if (
      external
        ? volume.name !== external ||
          volume.external !== true ||
          keys(volume).some(key => !['name', 'external'].includes(key))
        : volume.name !== `${config.name}_${name}` || keys(volume).some(key => key !== 'name')
    ) {
      add(
        `volume:${name}`,
        'VOLUME_ISOLATION',
        'Volumes must be project-scoped; external/driver-backed host mounts are forbidden.',
      );
    }
  }
  // The box keeps no secrets of its own, so no service holds a credential file.
  if (keys(config.secrets).length) add('$secrets', 'SECRET_DEFINITION', 'The product defines no secrets.');
  for (const name of keys(config.secrets))
    add(`secret:${name}`, 'SECRET_DEFINITION', 'The product defines no secrets.');
  for (const key of keys(config)) {
    if (!['name', 'services', 'networks', 'volumes', 'secrets'].includes(key) && !key.startsWith('x-')) {
      add('$project', 'UNSUPPORTED_CONFIG', 'Unexpected top-level configuration surface.');
    }
  }
  return violations;
}

type AddViolation = (service: string, rule: string, message: string) => void;
function checkService(name: string, service: ObjectMap, fixture: boolean, add: AddViolation) {
  const browser = name === 'browser' && !fixture;
  const work = name === 'work' && !fixture;
  const max = limits(browser ? 'browser' : work ? 'work' : 'other');
  const require = (ok: boolean, rule: string, message: string) => {
    if (!ok) add(name, rule, message);
  };
  require(service.init === undefined, 'INIT', 'No service enables the Docker init reaper.');
  require(service.privileged === undefined ||
    service.privileged === false, 'PRIVILEGED', 'Privileged containers are forbidden.');
  require(!present(service.ports), 'PORTS', 'Host port publishing is forbidden.');
  require(!fixture && offline.includes(name)
    ? service.network_mode === 'none'
    : !present(
        service.network_mode,
      ), 'NETWORK_MODE', 'Network namespace overrides are forbidden; only the file service runs without a network.');
  require(!present(service.pid), 'PID_NAMESPACE', 'PID namespace sharing is forbidden.');
  require(!present(service.ipc), 'IPC_NAMESPACE', 'IPC namespace sharing is forbidden.');
  require(!present(service.cap_add), 'CAP_ADD', 'Adding capabilities is forbidden.');
  require(array(service.cap_drop).includes('ALL'), 'CAP_DROP', 'Drop all capabilities.');
  const security = array(service.security_opt);
  require(security.some(
    value => value === 'no-new-privileges:true' || value === 'no-new-privileges=true',
  ), 'NO_NEW_PRIVILEGES', 'Explicit no-new-privileges is required.');
  require(!security.some(
    value => typeof value === 'string' && /(?:seccomp|apparmor)[:=]unconfined/i.test(value),
  ), 'UNCONFINED', 'Unconfined seccomp/AppArmor is forbidden.');
  const browserSeccomp = 'seccomp=./docker/seccomp-browser.json';
  require(security.every(
    value =>
      value === 'no-new-privileges:true' ||
      value === 'no-new-privileges=true' ||
      (browser && value === browserSeccomp && browserSeccompIntact()),
  ), 'SECURITY_OPTIONS', 'Only browser may use the reviewed content-locked seccomp profile.');
  if (browser)
    require(security.includes(browserSeccomp) &&
      browserSeccompIntact(), 'BROWSER_SECCOMP', 'Browser requires the exact reviewed seccomp file and content hash.');
  require(service.read_only === true, 'READ_ONLY', 'Root filesystem must be read-only.');
  const tmpfs = array(service.tmpfs);
  const tmpOptions = tmpfs.length === 1 && typeof tmpfs[0] === 'string' ? tmpfs[0].split(':') : [];
  require(tmpOptions[0] === '/tmp' &&
    sameSet(
      tmpOptions[1]?.split(',') ?? [],
      browser ? browserTmpfs : work ? workTmpfs : ['rw', 'noexec', 'nosuid', 'nodev', 'size=16m', 'mode=1777'],
    ) &&
    tmpOptions.length === 2, 'TMPFS', 'Only a bounded hardened /tmp tmpfs is allowed.');
  require(positive(service.pids_limit) &&
    Number.isInteger(Number(service.pids_limit)) &&
    Number(service.pids_limit) <=
      max.pids, 'PIDS_LIMIT', `A positive integer PID limit of at most ${max.pids} is required.`);
  require(positive(service.mem_limit) &&
    Number(service.mem_limit) <=
      max.memory, 'MEMORY_LIMIT', `A positive memory limit of at most ${max.memory / 1024 ** 3} GiB is required.`);
  require(positive(service.cpus) &&
    Number(service.cpus) <= max.cpus, 'CPU_LIMIT', `A positive CPU limit of at most ${max.cpus} is required.`);
  const uid = typeof service.user === 'string' ? service.user.split(':') : [];
  require(uid.length <= 2 &&
    uid.length > 0 &&
    uid.every(
      part => /^\d+$/.test(part) && Number(part) > 0,
    ), 'NON_ROOT', 'An explicit nonzero numeric UID (and GID if supplied) is required.');
  require(!present(service.container_name), 'CONTAINER_NAME', 'Fixed container names are forbidden.');
  require(!present(service.devices) &&
    !present(service.device_cgroup_rules), 'DEVICES', 'Device passthrough is forbidden.');
  require(!present(service.use_api_socket), 'RUNTIME_SOCKET', 'Runtime API socket injection is forbidden.');
  require(keys(service.environment).length === 0 &&
    array(service.environment).length ===
      0, 'CREDENTIAL_ENV', 'The stack allows no environment variables; credentials belong in secret files.');
  const command =
    name === 'agent-core' && !fixture
      ? ['node', '/app/console.mjs']
      : name === 'fixture-fake-internet' && fixture
        ? ['node', '/app/fixture.mjs']
        : browser
          ? ['node', '/app/browser.mjs']
          : undefined;
  require(command
    ? isDeepStrictEqual(service.command, command)
    : !present(service.command) ||
        isDeepStrictEqual(service.command, [
          'node',
          '/app/stub.mjs',
        ]), 'CREDENTIAL_COMMAND', 'Only the reviewed service command is permitted; fixture mode is test-only.');
  require(!present(service.entrypoint), 'CREDENTIAL_COMMAND', 'Entrypoint overrides are forbidden.');
  require(keys(service.labels).length === 0 &&
    array(service.labels).length === 0, 'CREDENTIAL_LABEL', 'The stack allows no service labels.');
  const build = object(service.build);
  require(keys(build.args).length === 0 &&
    array(build.args).length === 0, 'CREDENTIAL_BUILD_ARG', 'Build args are forbidden.');
  const dockerfilePath = browser
    ? 'docker/Dockerfile.browser'
    : work
      ? 'docker/Dockerfile.work'
      : name === 'agent-core' && !fixture
        ? 'docker/Dockerfile.agent'
        : 'docker/Dockerfile';
  require(build.context === packageRoot &&
    build.dockerfile === dockerfilePath &&
    keys(build).every(key =>
      ['context', 'dockerfile'].includes(key),
    ), 'BUILD_SOURCE', 'Only the reviewed local Dockerfile for this service and context are allowed.');
  require(!present(service.image) ||
    (typeof service.image === 'string' &&
      /@sha256:[a-f0-9]{64}$/.test(service.image)), 'IMAGE_DIGEST', 'Image references must be pinned by digest.');
  // The stack builds locally, so check the actual base-image references as well as Compose images.
  const dockerfile = readFileSync(resolve(packageRoot, dockerfilePath), 'utf8');
  const froms = dockerfile.split('\n').filter(line => /^\s*FROM\s/i.test(line));
  require(froms.length > 0 &&
    froms.every(line =>
      /^FROM\s+\S+@sha256:[a-f0-9]{64}\s*$/i.test(line),
    ), 'IMAGE_DIGEST', 'Every Dockerfile base image must be pinned by digest.');
  require(!/^\s*(ARG|ENV|LABEL)\s/im.test(
    dockerfile,
  ), 'CREDENTIAL_BUILD_ARG', 'Dockerfile must not embed credentials in metadata.');
  // Under WSL2 a crash dump has no size cap; docker/no-core-dumps.sh turns them off for every process. It may exec
  // tini as PID 1 (the browser: it reaps orphans), which keeps the setting like every process after it.
  const entrypoints = dockerfile.split('\n').filter(line => /^\s*ENTRYPOINT\s/i.test(line));
  require(entrypoints.length === 1 &&
    /^ENTRYPOINT \["\/usr\/local\/bin\/no-core-dumps"(, "\/usr\/bin\/tini", "--")?\]\s*$/.test(entrypoints[0]!) &&
    /^COPY --chmod=755 docker\/no-core-dumps\.sh \/usr\/local\/bin\/no-core-dumps\s*$/m.test(
      dockerfile,
    ), 'CORE_DUMPS', 'Every image must start through no-core-dumps so a crash cannot write a memory dump.');
  const health = object(service.healthcheck);
  require(health.disable !== true &&
    isDeepStrictEqual(health.test, ['CMD', 'node', browser ? '/app/browser.mjs' : '/app/stub.mjs', '--healthcheck']) &&
    positive(health.retries) &&
    positiveDuration(health.timeout) &&
    positiveDuration(
      health.interval,
    ), 'HEALTHCHECK', 'An enabled bounded local healthcheck for this service is required.');
  const networks = object(service.networks);
  require(sameSet(keys(networks), fixture ? ['outside'] : (networkMatrix[name] ?? [])) &&
    Object.entries(networks).every(([network, value]) => {
      const alias = fixture ? undefined : listenerAliases[name]?.[network];
      return alias ? isDeepStrictEqual(value, { aliases: [alias] }) : value === null || keys(value).length === 0;
    }), 'NETWORK_MEMBERSHIP', 'Network attachments must exactly match the reviewed set (fixtures: outside only).');
  for (const value of array(service.volumes)) {
    const mount = object(value);
    require(!/docker\.sock|containerd\.sock|podman\.sock|docker_engine|cri-dockerd\.sock/i.test(
      JSON.stringify(mount),
    ), 'RUNTIME_SOCKET', 'Runtime socket mounts are forbidden.');
    require(mount.type !== 'bind', 'HOST_BIND', 'Host bind mounts are forbidden.');
    const owner = typeof mount.source === 'string' ? volumeOwners[mount.source] : undefined;
    require(!fixture &&
      mount.type === 'volume' &&
      owner?.mounts[name] !== undefined &&
      owner.mounts[name].target === mount.target &&
      (mount.read_only === true) === (owner.mounts[name].readOnly === true) &&
      keys(mount).every(key => ['type', 'source', 'target', 'volume', 'read_only'].includes(key)) &&
      keys(mount.volume).length ===
        0, 'VOLUME_OWNERSHIP', 'Volumes may only be mounted at their owning service and target.');
  }
  const expectedVolumes = fixture
    ? []
    : Object.entries(volumeOwners)
        .filter(([, owner]) => owner.mounts[name] !== undefined)
        .map(([source]) => source);
  require(sameSet(
    array(service.volumes).map(value => object(value).source),
    expectedVolumes,
  ), 'VOLUME_OWNERSHIP', 'Each service must mount exactly its owned volumes.');
  require(!present(service.secrets), 'SECRET_OWNERSHIP', 'No service mounts secrets.');
  const supported = [
    'build',
    'image',
    'user',
    'security_opt',
    'cap_drop',
    'read_only',
    'tmpfs',
    'pids_limit',
    'mem_limit',
    'cpus',
    'healthcheck',
    'networks',
    'volumes',
    'secrets',
    'command',
    'entrypoint',
    'environment',
    'labels',
    'privileged',
    'ports',
    'network_mode',
    'pid',
    'ipc',
    'cap_add',
    'container_name',
    'devices',
    'device_cgroup_rules',
    'use_api_socket',
    'init',
  ];
  require(keys(service).every(key =>
    supported.includes(key),
  ), 'UNSUPPORTED_SERVICE', 'Unexpected service configuration surface.');
}

/** Validate product independently, then allow ONLY additional fixture-* services with no trusted mounts. */
export function checkTestOverride(productInput: unknown, mergedInput: unknown): Violation[] {
  const violations = checkProductConfig(productInput);
  const product = object(productInput);
  const merged = object(mergedInput);
  const add: AddViolation = (service, rule, message) => {
    violations.push({ service, rule, message });
  };
  for (const [name, service] of Object.entries(object(product.services))) {
    if (!isDeepStrictEqual(service, object(merged.services)[name])) {
      add(name, 'OVERRIDE_PRODUCT_SERVICE', 'Test overrides must not change any product service.');
    }
  }
  for (const key of new Set([...keys(product), ...keys(merged)])) {
    if (key !== 'services' && !isDeepStrictEqual(product[key], merged[key])) {
      add('$project', 'OVERRIDE_RESOURCE', 'Test overrides must not alter product resources or top-level settings.');
    }
  }
  for (const [name, service] of Object.entries(object(merged.services))) {
    if (name in object(product.services)) continue;
    if (!/^fixture-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name))
      add(name, 'FIXTURE_NAME', 'Test-only services must have a fixture- prefix.');
    checkService(name, object(service), true, add);
  }
  return violations;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const product = renderCompose();
    const violations = process.argv.includes('--test-override')
      ? checkTestOverride(product, renderCompose(['compose.yaml', 'compose.test.yaml']))
      : checkProductConfig(product);
    console.log(JSON.stringify(violations, null, 2));
    process.exitCode = violations.length ? 1 : 0;
  } catch (error) {
    if (error instanceof ComposeSourceError) console.error(JSON.stringify(error.violations, null, 2));
    else console.error('Compose validation failed before completion.');
    process.exitCode = 1;
  }
}
