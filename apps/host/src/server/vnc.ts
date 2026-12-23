// /vnc: a signed-in page's noVNC connection to the box browser's VNC server. The host pipes the socket's binary
// frames to `exec -T browser node /opt/box/vnc-pipe.mjs` (RFB on stdio) and back. The first frame is the text
// {"t":"vnc.ready"} once the pipe is up (the page then hands the socket to noVNC); after it only RFB flows. Whether the
// viewer's mouse and keys reach the browser is set on the VNC server by the takeover lock, not here.
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { WebSocketConnection } from './websocket.ts';

/** noVNC's own messages are small: keys, pointer, a clipboard of a few MB at most. */
export const MAX_VNC_MESSAGE = 4 * 1024 * 1024;
const MAX_BUFFERED = 8 * 1024 * 1024;

export interface VncPipes {
  spawn(): ChildProcessWithoutNullStreams;
  /** The session is still signed in (checked once a minute). */
  sessionActive(sessionId: string): boolean;
  log(line: string): void;
}

export class VncBridge {
  readonly #pipes: VncPipes;
  readonly #open = new Map<WebSocketConnection, { sessionId: string; child: ChildProcessWithoutNullStreams }>();
  readonly #timer: ReturnType<typeof setInterval>;

  constructor(pipes: VncPipes) {
    this.#pipes = pipes;
    this.#timer = setInterval(() => this.#expire(), 60_000);
    this.#timer.unref();
  }

  attach(ws: WebSocketConnection, sessionId: string) {
    const child = this.#pipes.spawn();
    this.#open.set(ws, { sessionId, child });
    let ready = false;
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      this.#open.delete(ws);
      child.stdin.end();
      child.kill();
      ws.close(1000, 'vnc closed');
    };
    child.stdout.on('data', (chunk: Buffer) => {
      if (!ready) {
        ready = true;
        ws.send(JSON.stringify({ t: 'vnc.ready' }));
      }
      // A viewer that cannot keep up is dropped; it reconnects and gets a fresh framebuffer.
      if (ws.bufferedBytes > MAX_BUFFERED) end();
      else ws.sendBinary(chunk);
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-500);
    });
    child.on('error', error => {
      this.#pipes.log(`[vnc] Could not start the VNC pipe: ${error.message}`);
      end();
    });
    child.on('close', code => {
      if (code && !ended) this.#pipes.log(`[vnc] VNC pipe ended (${code}): ${stderr.trim().split('\n').at(-1) ?? ''}`);
      end();
    });
    child.stdin.on('error', () => end());
    ws.onBinary = data => {
      if (!ended) child.stdin.write(data);
    };
    ws.onText = () => {};
    ws.onClose = end;
  }

  closeSession(sessionId: string) {
    for (const [ws, open] of this.#open) if (open.sessionId === sessionId) ws.close(4401, 'signed out');
  }

  close() {
    clearInterval(this.#timer);
    for (const ws of [...this.#open.keys()]) ws.close(1001, 'host stopping');
  }

  #expire() {
    for (const [ws, open] of this.#open)
      if (!this.#pipes.sessionActive(open.sessionId)) ws.close(4401, 'session ended');
  }
}
