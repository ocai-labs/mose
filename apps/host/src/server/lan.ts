// Settings → Devices "Allow LAN access": while it is on, the
// host's listener moves from 127.0.0.1 to 0.0.0.0 and takes Host names that are this computer's LAN addresses (read per
// request, so a new DHCP lease just works) or <name>.local; any other name is still refused, against DNS rebinding.
// Turning it off moves the listener back and drops every connection from another machine, so LAN pages are signed
// out of this host until it is on again. A host that does not listen on 127.0.0.1 (in Docker, where compose.yaml
// decides who reaches the port) offers no switch: there LAN access is on when docker-up.mjs published the port to the
// network and named the computer's LAN Host names (`fixedHosts`, read from the computer, which the container cannot
// see), and only those names pass.
import type http from 'node:http';
import type net from 'node:net';
import { hostname, type NetworkInterfaceInfo, networkInterfaces } from 'node:os';
import type { SettingsState } from '@mose/protocol';

// Virtual switches (WSL, Docker, Hyper-V, VMs): their addresses still pass the Host check but are not offered as links.
const VIRTUAL = /vEthernet|WSL|docker|^br-|^veth|virbr|VirtualBox|VMware|Hyper-V/i;
const rank = (ip: string) =>
  ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 2 : 3;

/** This computer's IPv4 addresses other devices can reach, the likeliest home-network one first. */
export function lanAddresses(
  withVirtual = false,
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): string[] {
  const found = new Set<string>();
  for (const [name, entries] of Object.entries(interfaces)) {
    if (!withVirtual && VIRTUAL.test(name)) continue;
    for (const entry of entries ?? [])
      if (entry.family === 'IPv4' && !entry.internal && !entry.address.startsWith('169.254.')) found.add(entry.address);
  }
  return [...found].sort((a, b) => rank(a) - rank(b));
}

/** Host headers a LAN page may send: every current address and <name>.local, on the host's port. */
export function lanHosts(port: number, interfaces?: NodeJS.Dict<NetworkInterfaceInfo[]>): string[] {
  return [...lanAddresses(true, interfaces), `${hostname().toLowerCase()}.local`].map(name => `${name}:${port}`);
}

export const isLoopback = (address: string | undefined) =>
  address !== undefined && (address === '::1' || /^(?:::ffff:)?127\./.test(address));

export interface LanOptions {
  port: number;
  /** The address the host was started on: only 127.0.0.1 offers the switch. */
  listen: string;
  /** Without the switch (Docker): the LAN Host names, with the published port, that may reach this host. */
  fixedHosts?: string[];
  /** The state changed (listening, or why turning it on failed): pages get the settings again. */
  changed(): void;
  log(line: string): void;
  /** The network interfaces (tests pass their own). */
  interfaces?(): NodeJS.Dict<NetworkInterfaceInfo[]>;
}

export class LanAccess {
  readonly #o: LanOptions;
  #server: http.Server | undefined;
  /** The port the host listens on (the configured one until it listens: 0 picks one). */
  #port: number;
  #listening = false;
  #error: string | undefined;
  #switching = Promise.resolve();
  /** Every open connection, to drop the LAN ones when access goes off. */
  readonly #sockets = new Set<net.Socket>();

  constructor(options: LanOptions) {
    this.#o = options;
    this.#port = options.port;
  }

  /** Whether this host can switch LAN access (it was started on 127.0.0.1). */
  get offered(): boolean {
    return this.#o.listen === '127.0.0.1';
  }

  get listening(): boolean {
    return this.#listening;
  }

  /** The listener to move; its connections are tracked from here on. */
  attach(server: http.Server) {
    this.#server = server;
    server.on('listening', () => {
      const address = server.address();
      if (address && typeof address === 'object') this.#port = address.port;
    });
    server.on('connection', (socket: net.Socket) => {
      this.#sockets.add(socket);
      socket.once('close', () => this.#sockets.delete(socket));
    });
  }

  /** A LAN Host name the page may use while access is on. */
  hostOk(host: string | undefined): boolean {
    if (host === undefined) return false;
    if (!this.offered) return this.#fixed.includes(host.toLowerCase());
    return this.#listening && lanHosts(this.#port, this.#o.interfaces?.()).includes(host.toLowerCase());
  }

  get #fixed(): string[] {
    return this.offered ? [] : (this.#o.fixedHosts ?? []);
  }

  state(): NonNullable<SettingsState['lan']> {
    if (!this.offered) {
      // The addresses a phone types; <name>.local is accepted but not listed (not every device resolves it).
      const urls = this.#fixed.filter(host => /^\d+\.\d+\.\d+\.\d+(:\d+)?$/.test(host)).map(host => `http://${host}/`);
      return { listening: this.#fixed.length > 0, urls, fixed: true };
    }
    return {
      listening: this.#listening,
      urls: this.#listening
        ? lanAddresses(false, this.#o.interfaces?.()).map(address => `http://${address}:${this.#port}/`)
        : [],
      ...(this.#error ? { error: this.#error } : {}),
    };
  }

  /** Moves the listener (one switch at a time); resolves once it listens where `want` says, or failed to. */
  apply(want: boolean): Promise<void> {
    this.#switching = this.#switching.then(() => this.#switch(want));
    return this.#switching;
  }

  async #switch(want: boolean) {
    const server = this.#server;
    if (!server || !this.offered || want === this.#listening) return;
    this.#error = undefined;
    try {
      await this.#relisten(server, want ? '0.0.0.0' : '127.0.0.1');
      this.#listening = want;
    } catch (error) {
      this.#error = `Could not open LAN access: ${(error as NodeJS.ErrnoException).code ?? String(error)}`;
      this.#o.log(`[lan] ${this.#error}`);
      this.#listening = false;
      await this.#relisten(server, '127.0.0.1').catch((again: unknown) =>
        this.#o.log(`[lan] The page is no longer served: ${again instanceof Error ? again.message : String(again)}`),
      );
    }
    this.#o.log(this.#listening ? `[lan] LAN access on, port ${this.#port}` : '[lan] LAN access off');
    if (!this.#listening) for (const socket of this.#sockets) if (!isLoopback(socket.remoteAddress)) socket.destroy();
    this.#o.changed();
  }

  /** Closing only stops new connections: open pages stay connected while it listens on the other address. */
  #relisten(server: http.Server, address: string): Promise<void> {
    if (server.listening) server.close();
    return new Promise((resolve, reject) => {
      const failed = (error: Error) => {
        server.off('listening', listening);
        reject(error);
      };
      const listening = () => {
        server.off('error', failed);
        resolve();
      };
      server.once('error', failed);
      server.once('listening', listening);
      server.listen(this.#port, address);
    });
  }
}
