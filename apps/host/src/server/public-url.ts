// The page's public HTTPS address. Two sources: MOSE_PUBLIC_URL, from
// a proxy the user runs themself, and the address Settings → Devices → Remote access sets while the host runs
// (tailscale/remote-access.ts); MOSE_PUBLIC_URL wins.
//
// MOSE_PUBLIC_URL: e.g. https://pi.example.ts.net from Tailscale Funnel, which
// terminates TLS on the device and forwards plain HTTP to 127.0.0.1:8787. Set, it adds exactly these rules:
// - that Host is accepted (it is ours, so DNS rebinding does not apply), and its Origin passes the WebSocket and POST
//   checks whatever Host the proxy sends;
// - a request is HTTPS for its cookie (Secure, __Host-) when its Host is the public host, or when a trusted proxy says
//   so with X-Forwarded-Proto: https or Forwarded: proto=https;
// - the CSP's connect-src allows wss://<public host>, and links the host prints or shows use the public URL.
// Unset, nothing changes. An address set while the host runs (PublicAccessSource below) adds the same rules.
//
// Trusted proxies: loopback always (as without the setting). In the host container (/.dockerenv), Docker's port
// mapping makes every connection, the proxy's included, arrive from the network's gateway, so the gateway of the
// container's default route (/proc/net/route) is trusted too. MOSE_TRUSTED_PROXIES (comma-separated IP addresses)
// replaces that detection when it is wrong or the proxy is elsewhere.
import { existsSync, readFileSync } from 'node:fs';
import { isIP } from 'node:net';

export interface PublicAccess {
  /** https://pi.example.ts.net/ */
  readonly url: string;
  /** https://pi.example.ts.net, as a browser's Origin header names it. */
  readonly origin: string;
  /** pi.example.ts.net (with :port unless 443), lower case, as a Host header names it. */
  readonly host: string;
  /** Peers besides loopback whose forwarded protocol is believed. */
  readonly trustedProxies: ReadonlySet<string>;
}

/** The public origin from MOSE_PUBLIC_URL: an https:// address with no path, query or credentials; throws otherwise. */
export function parsePublicUrl(value: string): { url: string; origin: string; host: string } {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error(`MOSE_PUBLIC_URL is not a URL: ${JSON.stringify(value)}`);
  }
  if (url.protocol !== 'https:')
    throw new Error(`MOSE_PUBLIC_URL must start with https:// (got ${JSON.stringify(value)})`);
  if (url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== ''))
    throw new Error(`MOSE_PUBLIC_URL must be only https://<host>, without a path (got ${JSON.stringify(value)})`);
  return { url: `${url.origin}/`, origin: url.origin, host: url.host.toLowerCase() };
}

/** An IPv4 address seen as ::ffff:a.b.c.d on a dual-stack socket, as a.b.c.d. */
export const peerAddress = (address: string | undefined) => address?.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '');

/** The IPv4 gateway of the default route in /proc/net/route (Linux), e.g. Docker's bridge gateway in a container. */
export function defaultGateway(routes: string): string | undefined {
  for (const line of routes.split('\n').slice(1)) {
    const [, destination, gateway, flags] = line.trim().split(/\s+/);
    // RTF_GATEWAY (0x2); the table holds addresses as little-endian hex.
    if (destination !== '00000000' || !gateway || !(Number.parseInt(flags ?? '0', 16) & 2)) continue;
    const bytes = gateway.match(/../g)?.map(byte => Number.parseInt(byte, 16));
    if (bytes?.length === 4 && bytes.some(Boolean)) return bytes.reverse().join('.');
  }
  return undefined;
}

export interface PublicAccessEnvironment {
  publicUrl?: string | undefined;
  trustedProxies?: string | undefined;
  /** Whether this process runs in a Docker container. */
  inContainer?: () => boolean;
  /** The contents of /proc/net/route. */
  routes?: () => string;
}

/** The setting from the environment; undefined without MOSE_PUBLIC_URL. Throws when it or MOSE_TRUSTED_PROXIES is invalid. */
export function publicAccessFromEnv({
  publicUrl = process.env.MOSE_PUBLIC_URL,
  trustedProxies = process.env.MOSE_TRUSTED_PROXIES,
  inContainer = () => existsSync('/.dockerenv'),
  routes = () => readFileSync('/proc/net/route', 'utf8'),
}: PublicAccessEnvironment = {}): PublicAccess | undefined {
  if (!publicUrl?.trim()) return undefined;
  const parsed = parsePublicUrl(publicUrl);
  let proxies: string[];
  if (trustedProxies?.trim()) {
    proxies = trustedProxies
      .split(',')
      .map(entry => peerAddress(entry.trim()))
      .filter((entry): entry is string => Boolean(entry));
    const bad = proxies.find(entry => !isIP(entry));
    if (bad) throw new Error(`MOSE_TRUSTED_PROXIES holds something other than IP addresses: ${JSON.stringify(bad)}`);
  } else {
    let gateway: string | undefined;
    try {
      gateway = inContainer() ? defaultGateway(routes()) : undefined;
    } catch {
      gateway = undefined;
    }
    proxies = gateway ? [gateway] : [];
  }
  return { ...parsed, trustedProxies: new Set(proxies.map(entry => entry.toLowerCase())) };
}

/** Where the address in effect comes from: MOSE_PUBLIC_URL, or one set while the host runs (e.g. Tailscale). */
export type PublicAccessKind = 'env' | 'runtime';

/** A proxy address as the trusted set holds it; throws when it is not an IP address. */
function proxyAddress(address: string): string {
  const entry = peerAddress(address.trim())?.toLowerCase();
  if (!entry || !isIP(entry)) throw new Error(`Not an IP address: ${JSON.stringify(address)}`);
  return entry;
}

/**
 * The public address as it is now. Read `current()` per request or use, never keep it: a runtime address (Tailscale
 * Serve or Funnel, set by the host while it runs) can come and go. MOSE_PUBLIC_URL always wins: while it is set, a
 * runtime address is kept but ignored. Proxies added at runtime are trusted on top of the address's own
 * (MOSE_TRUSTED_PROXIES or the container gateway for MOSE_PUBLIC_URL; none besides loopback for a runtime address).
 */
export class PublicAccessSource {
  readonly #env: PublicAccess | undefined;
  #runtime: { url: string; origin: string; host: string } | undefined;
  readonly #runtimeProxies = new Set<string>();
  #current: PublicAccess | undefined;
  readonly #listeners = new Set<(access: PublicAccess | undefined) => void>();

  /** env: publicAccessFromEnv()'s result, undefined without MOSE_PUBLIC_URL. */
  constructor(env?: PublicAccess) {
    this.#env = env;
    this.#current = this.#compute();
  }

  /** The address in effect now, or undefined when there is none. */
  current(): PublicAccess | undefined {
    return this.#current;
  }

  /** Where current() comes from: 'env' (MOSE_PUBLIC_URL, read-only in Settings), 'runtime', or undefined with none. */
  kind(): PublicAccessKind | undefined {
    return this.#env ? 'env' : this.#runtime ? 'runtime' : undefined;
  }

  /** Sets the runtime address (https://<host>, as parsePublicUrl takes it); ignored while MOSE_PUBLIC_URL is set. */
  setRuntime(url: string): void {
    this.#runtime = parsePublicUrl(url);
    this.#update();
  }

  /** Drops the runtime address. */
  clearRuntime(): void {
    this.#runtime = undefined;
    this.#update();
  }

  /** Trusts X-Forwarded-Proto and Forwarded from this peer (an IP address; throws otherwise). */
  addTrustedProxy(address: string): void {
    this.#runtimeProxies.add(proxyAddress(address));
    this.#update();
  }

  /** Stops trusting a peer added with addTrustedProxy; the address's own proxies stay. */
  removeTrustedProxy(address: string): void {
    this.#runtimeProxies.delete(proxyAddress(address));
    this.#update();
  }

  /** Called with the new value whenever current() changes; returns the unsubscribe. */
  onChange(fn: (access: PublicAccess | undefined) => void): () => void {
    this.#listeners.add(fn);
    return () => {
      this.#listeners.delete(fn);
    };
  }

  #compute(): PublicAccess | undefined {
    const base = this.#env ?? (this.#runtime ? { ...this.#runtime, trustedProxies: new Set<string>() } : undefined);
    if (!base) return undefined;
    if (![...this.#runtimeProxies].some(address => !base.trustedProxies.has(address))) return base;
    return { ...base, trustedProxies: new Set([...base.trustedProxies, ...this.#runtimeProxies]) };
  }

  #update() {
    const previous = this.#current;
    const next = this.#compute();
    const same =
      previous?.url === next?.url &&
      previous?.trustedProxies.size === next?.trustedProxies.size &&
      [...(next?.trustedProxies ?? [])].every(address => previous?.trustedProxies.has(address));
    if (same) return;
    this.#current = next;
    for (const fn of this.#listeners) fn(next);
  }
}
