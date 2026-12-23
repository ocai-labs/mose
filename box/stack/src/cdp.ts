// A minimal CDP client over the browser's WebSocket: numbered calls with a timeout, events to one listener.
type Json = Record<string, unknown>;
const cdpOrigin = 'http://browser-cdp:9222';

export class Cdp {
  #ws: WebSocket | undefined;
  #nextId = 0;
  #pending = new Map<
    number,
    { resolve: (value: Json) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  >();
  onEvent: (method: string, params: Json, sessionId: string | undefined) => void = () => {};

  /** `closed` resolves when the connection closes (wrapped: an async function would adopt a bare promise). */
  async connect(): Promise<{ closed: Promise<void> }> {
    const response = await fetch(`${cdpOrigin}/json/version`, { signal: AbortSignal.timeout(2000) });
    const { webSocketDebuggerUrl } = (await response.json()) as { webSocketDebuggerUrl: string };
    const ws = new WebSocket(webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error('CDP handshake timeout'));
      }, 3000);
      ws.onopen = () => {
        clearTimeout(timer);
        resolve();
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error('CDP connection failed'));
      };
    });
    this.#ws = ws;
    ws.onmessage = event => {
      const message = JSON.parse(String(event.data)) as Json;
      if (typeof message.id === 'number') {
        const pending = this.#pending.get(message.id);
        if (!pending) return;
        this.#pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.error) pending.reject(new Error(`CDP ${JSON.stringify(message.error)}`));
        else pending.resolve((message.result ?? {}) as Json);
      } else if (typeof message.method === 'string') {
        this.onEvent(message.method, (message.params ?? {}) as Json, message.sessionId as string | undefined);
      }
    };
    return {
      closed: new Promise(resolve => {
        ws.onclose = () => {
          this.#ws = undefined;
          for (const pending of this.#pending.values()) {
            clearTimeout(pending.timer);
            pending.reject(new Error('browser disconnected'));
          }
          this.#pending.clear();
          resolve();
        };
      }),
    };
  }

  call(method: string, params: Json = {}, sessionId?: string): Promise<Json> {
    const ws = this.#ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('browser disconnected'));
    return new Promise((resolve, reject) => {
      const id = ++this.#nextId;
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 10_000);
      this.#pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
}
