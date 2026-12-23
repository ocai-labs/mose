import { createHash } from 'node:crypto';
import type { Duplex } from 'node:stream';

// Minimal RFC 6455 server side, no extensions, no dependency. Text messages only, except where a connection opts
// into binary (the VNC stream, vnc.ts). Client frames must be masked (RFC 6455 §5.1).
const guid = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const acceptKey = (key: string) =>
  createHash('sha1')
    .update(key + guid)
    .digest('base64');

export function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  const header =
    length < 126
      ? Buffer.from([0x80 | opcode, length])
      : length < 65536
        ? Buffer.from([0x80 | opcode, 126, length >> 8, length & 0xff])
        : Buffer.concat([
            Buffer.from([0x80 | opcode, 127]),
            (() => {
              const b = Buffer.alloc(8);
              b.writeBigUInt64BE(BigInt(length));
              return b;
            })(),
          ]);
  return Buffer.concat([header, payload]);
}

export class ProtocolError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

type Decoded = { type: 'text' | 'binary' | 'close' | 'ping' | 'pong'; data: Buffer };
/** Incremental decoder. Returns complete text (and, if allowed, binary) messages; throws ProtocolError on violations. */
export class FrameDecoder {
  #buffer = Buffer.alloc(0);
  #fragments: Buffer[] = [];
  #fragmentBytes = 0;
  #fragmentType: 'text' | 'binary' = 'text';
  readonly maxMessage: number;
  readonly binary: boolean;
  constructor(maxMessage = 1024 * 1024, { binary = false } = {}) {
    this.maxMessage = maxMessage;
    this.binary = binary;
  }

  // Chunks of a large frame wait here until the whole frame has arrived, so a multi-MB message
  // (attached documents) is copied once instead of once per socket chunk.
  #pending: Buffer[] = [];
  #pendingBytes = 0;
  #wanted = 0;

  push(chunk: Buffer): Decoded[] {
    const out: Decoded[] = [];
    this.#pending.push(chunk);
    this.#pendingBytes += chunk.length;
    if (this.#buffer.length + this.#pendingBytes < this.#wanted) return out;
    this.#buffer = Buffer.concat([this.#buffer, ...this.#pending]);
    this.#pending = [];
    this.#pendingBytes = 0;
    const wait = (bytes: number) => {
      this.#wanted = bytes;
      return out;
    };
    for (;;) {
      const b = this.#buffer;
      if (b.length < 2) return wait(2);
      const fin = (b[0]! & 0x80) !== 0;
      if (b[0]! & 0x70) throw new ProtocolError(1002, 'reserved bits set');
      const opcode = b[0]! & 0x0f;
      if (!(b[1]! & 0x80)) throw new ProtocolError(1002, 'client frames must be masked');
      let length = b[1]! & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (b.length < 4) return wait(4);
        length = b.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (b.length < 10) return wait(10);
        const big = b.readBigUInt64BE(2);
        if (big > BigInt(this.maxMessage)) throw new ProtocolError(1009, 'message too big');
        length = Number(big);
        offset = 10;
      }
      if (length > this.maxMessage) throw new ProtocolError(1009, 'message too big');
      if (b.length < offset + 4 + length) return wait(offset + 4 + length);
      const mask = b.subarray(offset, offset + 4);
      const payload = Buffer.from(b.subarray(offset + 4, offset + 4 + length));
      for (let i = 0; i < payload.length; i++) payload[i]! ^= mask[i % 4]!;
      this.#buffer = b.subarray(offset + 4 + length);
      if (opcode >= 0x8) {
        if (!fin || length > 125) throw new ProtocolError(1002, 'bad control frame');
        if (opcode === 0x8) out.push({ type: 'close', data: payload });
        else if (opcode === 0x9) out.push({ type: 'ping', data: payload });
        else if (opcode === 0xa) out.push({ type: 'pong', data: payload });
        else throw new ProtocolError(1002, 'unknown control opcode');
        continue;
      }
      if (opcode === 0x2 && !this.binary) throw new ProtocolError(1003, 'binary messages are not accepted');
      const starts = opcode === 0x1 || opcode === 0x2;
      if (starts ? this.#fragments.length > 0 : opcode !== 0x0 || this.#fragments.length === 0) {
        throw new ProtocolError(1002, 'bad fragmentation');
      }
      if (starts) this.#fragmentType = opcode === 0x2 ? 'binary' : 'text';
      this.#fragmentBytes += payload.length;
      if (this.#fragmentBytes > this.maxMessage) throw new ProtocolError(1009, 'message too big');
      this.#fragments.push(payload);
      if (fin) {
        out.push({ type: this.#fragmentType, data: Buffer.concat(this.#fragments) });
        this.#fragments = [];
        this.#fragmentBytes = 0;
      }
    }
  }
}

export class WebSocketConnection {
  readonly socket: Duplex;
  #decoder: FrameDecoder;
  #closed = false;
  onText: (text: string) => void = () => {};
  /** Only on a connection made with `binary: true`. */
  onBinary: (data: Buffer) => void = () => {};
  onClose: () => void = () => {};

  constructor(socket: Duplex, maxMessage?: number, options: { binary?: boolean } = {}) {
    this.socket = socket;
    this.#decoder = new FrameDecoder(maxMessage, options);
    socket.on('data', (chunk: Buffer) => {
      let messages: ReturnType<FrameDecoder['push']>;
      try {
        messages = this.#decoder.push(chunk);
      } catch (error) {
        this.close(error instanceof ProtocolError ? error.code : 1002, 'protocol error');
        return;
      }
      for (const message of messages) {
        if (this.#closed) return;
        if (message.type === 'text') this.onText(message.data.toString('utf8'));
        else if (message.type === 'binary') this.onBinary(message.data);
        else if (message.type === 'ping') socket.write(encodeFrame(0xa, message.data));
        else if (message.type === 'close') this.close(1000, '');
      }
    });
    const end = () => {
      if (!this.#closed) {
        this.#closed = true;
        this.onClose();
      }
    };
    socket.on('close', end);
    socket.on('error', end);
  }

  get bufferedBytes(): number {
    return this.socket.writableLength;
  }
  get closed(): boolean {
    return this.#closed;
  }

  send(text: string) {
    if (!this.#closed) this.socket.write(encodeFrame(0x1, Buffer.from(text, 'utf8')));
  }

  /** False when the socket's buffer is full: pause the source until 'drain'. */
  sendBinary(data: Buffer): boolean {
    return this.#closed ? false : this.socket.write(encodeFrame(0x2, data));
  }

  close(code = 1000, reason = '') {
    if (this.#closed) return;
    this.#closed = true;
    const payload = Buffer.alloc(2 + Buffer.byteLength(reason));
    payload.writeUInt16BE(code);
    payload.write(reason, 2);
    this.socket.end(encodeFrame(0x8, payload));
    setTimeout(() => this.socket.destroy(), 1000).unref();
    this.onClose();
  }
}

/** Answers a valid upgrade request with 101; false (and a 400) when it is not one. `protocol`: echoed if offered. */
export function acceptUpgrade(
  req: { headers: Record<string, string | string[] | undefined> },
  socket: Duplex,
  protocol?: string,
): boolean {
  const key = req.headers['sec-websocket-key'];
  const version = req.headers['sec-websocket-version'];
  if (typeof key !== 'string' || !/^[A-Za-z0-9+/]{22}==$/.test(key) || version !== '13') {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    return false;
  }
  const offered = String(req.headers['sec-websocket-protocol'] ?? '')
    .split(',')
    .map(value => value.trim());
  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey(key)}`,
      ...(protocol && offered.includes(protocol) ? [`Sec-WebSocket-Protocol: ${protocol}`] : []),
      '',
      '',
    ].join('\r\n'),
  );
  return true;
}
