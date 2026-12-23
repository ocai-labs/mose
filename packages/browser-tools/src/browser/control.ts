import net from 'node:net';
import { NeedsUser } from '../contracts.ts';
import { BrowserToolError } from './elements.ts';
export class BrowserControlError extends Error {}
const CONSOLE_FAILURES = new Set([
  'navigation failed',
  'navigation timed out',
  'no page',
  'browser disconnected',
  'stale tab',
  'unknown tab',
  'bad URL',
  'bad number',
  'bad string',
  'bad option',
  'unknown input kind',
  'unsupported agent key',
  'unsupported agent chord',
]);
/** Says which console check failed, from the console's own fixed strings only. A CDP error is
 * reduced to its method or numeric code; its message text never reaches the model. */
export function consoleFailure(message: unknown): string {
  if (typeof message !== 'string') return 'control request failed';
  if (CONSOLE_FAILURES.has(message)) return message;
  const timeout = /^CDP timeout: ([A-Za-z]{1,32}\.[A-Za-z]{1,64})$/.exec(message);
  if (timeout) return `CDP timeout on ${timeout[1]}`;
  const code = /^CDP \{"code":(-?\d{1,6})[,}]/.exec(message);
  return code ? `CDP error ${code[1]}` : 'control request failed';
}

/** Trusted host integration, never supplied by the model or a tool argument.
 * run must serialize with console takeover and revoke/interrupt input when the human takes over.
 * SocketBrowserControl uses the takeover arbiter in box/stack/src/console.ts through its fixed private
 * socket lease/action path. Human takeover invalidates the epoch; new leases fail
 * fast until handback. The separate LeaseBrowserControl remains fail-closed by default.
 */
export interface BrowserControl {
  readonly consoleUrl?: string;
  run<T>(action: () => Promise<T>): Promise<T>;
  action?(url: string, command: Record<string, unknown>): Promise<void>;
}

/** The lease implementation must enforce takeover throughout run, including awaits. */
export interface BrowserLease extends BrowserControl {
  readonly controller: 'agent' | 'user';
  readonly expiresAt: number;
}

export class LeaseBrowserControl implements BrowserControl {
  constructor(private readonly lease?: BrowserLease) {}
  async run<T>(action: () => Promise<T>): Promise<T> {
    const lease = this.lease;
    if (lease?.controller !== 'agent' || !Number.isFinite(lease.expiresAt) || lease.expiresAt <= Date.now()) {
      throw new NeedsUser('unexpected', 'Browser control requires an active agent lease', { control: 'lease' });
    }
    return lease.run(action);
  }
}

/** Every input is executed by the console, under its current lease epoch. Reads may
 * await Playwright, but no Playwright input path is used with this controller. */
export class SocketBrowserControl implements BrowserControl {
  #socket: net.Socket | undefined;
  #epoch: number | undefined;
  #sessionEpoch: number | undefined;
  #next = 0;
  #pending = new Map<
    number,
    { resolve(value: Record<string, any>): void; reject(error: Error): void; timer: NodeJS.Timeout }
  >();
  viewport?: { displayWidth: number; displayHeight: number };
  consoleUrl = '';
  constructor(private readonly options: { connect?: () => net.Socket; timeoutMs?: number } = {}) {}
  #fail(error: BrowserControlError) {
    for (const p of this.#pending.values()) {
      clearTimeout(p.timer);
      p.reject(error);
    }
    this.#pending.clear();
  }
  async #connect() {
    if (this.#socket) return;
    const socket = this.options.connect?.() ?? net.createConnection('/tmp/mose-console.sock');
    this.#socket = socket;
    socket.setEncoding('utf8');
    let buffer = '';
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      if (buffer.length > 65536) {
        this.#fail(new BrowserControlError('Browser console response too large'));
        socket.destroy();
        return;
      }
      for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let data: Record<string, any>;
        try {
          data = JSON.parse(line);
          if (!data || typeof data !== 'object' || !Number.isSafeInteger(data.id)) throw new Error();
        } catch {
          this.#fail(new BrowserControlError('Malformed browser console response'));
          socket.destroy();
          return;
        }
        const pending = this.#pending.get(data.id);
        if (!pending) continue;
        clearTimeout(pending.timer);
        this.#pending.delete(data.id);
        // Only the console's own fixed strings are matched; any other text stays out of errors.
        if (data.t === 'error')
          pending.reject(
            data.code === 'not-in-control'
              ? new NeedsUser('unexpected', 'Browser lease revoked; agent input paused', { control: 'revoked' })
              : data.code === 'bad-message' && data.message === 'stale page'
                ? new BrowserToolError(
                    'The tab moved to another site before the action ran, so it was not completed; call browser_tab_list for the current URL, then take a new snapshot',
                  )
                : new BrowserControlError(`Browser console: ${consoleFailure(data.message)}`),
          );
        else pending.resolve(data);
      }
    });
    const fail = () => {
      this.#socket = undefined;
      this.#fail(new BrowserControlError('Browser console unavailable'));
    };
    socket.on('error', fail);
    socket.on('close', fail);
    await new Promise<void>((resolve, reject) => {
      const clear = () => {
        clearTimeout(timer);
        socket.off('connect', connected);
        socket.off('error', unavailable);
        socket.off('close', unavailable);
      };
      const connected = () => {
        clear();
        resolve();
      };
      const unavailable = () => {
        clear();
        reject(new BrowserControlError('Browser console unavailable'));
      };
      const timer = setTimeout(() => {
        unavailable();
        socket.destroy();
      }, this.options.timeoutMs ?? 20_000);
      socket.once('connect', connected);
      socket.once('error', unavailable);
      socket.once('close', unavailable);
    });
  }
  async #rpc(t: string, extra: Record<string, unknown> = {}, timeoutMs = this.options.timeoutMs ?? 20_000) {
    await this.#connect();
    const id = ++this.#next;
    return new Promise<Record<string, any>>((resolve, reject) => {
      // Leave time to report the failure before the host's 60 s watchdog kills the runner.
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new BrowserControlError('Browser lease timed out'));
        this.#socket?.destroy();
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      try {
        this.#socket!.write(`${JSON.stringify({ t, id, epoch: this.#epoch, ...extra })}\n`);
      } catch {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(new BrowserControlError('Browser console write failed'));
        this.#socket?.destroy();
      }
    });
  }
  async display() {
    await this.run(async () => {});
    if (!this.viewport) throw new Error('Browser viewport unavailable');
    return this.viewport;
  }
  async run<T>(work: () => Promise<T>): Promise<T> {
    const lease = await this.#rpc('lease.begin');
    this.#epoch = lease.epoch;
    this.consoleUrl = typeof lease.url === 'string' ? lease.url : '';
    if (lease.viewport)
      this.viewport = {
        displayWidth: Math.round(lease.viewport.clientWidth),
        displayHeight: Math.round(lease.viewport.clientHeight),
      };
    try {
      if (!Number.isSafeInteger(this.#epoch)) throw new BrowserControlError('Invalid browser lease epoch');
      if (this.#sessionEpoch === undefined) this.#sessionEpoch = this.#epoch;
      else if (this.#sessionEpoch !== this.#epoch)
        throw new NeedsUser('unexpected', 'human intervened between actions', { control: 'intervened' });
      const result = await work();
      await this.#rpc('lease.check');
      return result;
    } finally {
      await this.#rpc('lease.end', {}, Math.min(this.options.timeoutMs ?? 1000, 1000)).catch(() => {});
      this.#epoch = undefined;
    }
  }
  async action(url: string, command: Record<string, unknown>) {
    if (this.#epoch === undefined) throw new NeedsUser('unexpected', 'Browser lease absent', { control: 'lease' });
    await this.#rpc('lease.action', { url, command });
  }
  close() {
    this.#socket?.destroy();
  }
}
