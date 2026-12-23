import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { encodeFrame, type FrameHeader, FrameReader } from '../../docker/files.mjs';
import { packageRoot } from '../../src/config-check.ts';

export interface Answer {
  header: FrameHeader;
  body: Buffer;
}

/** A test-side client of docker/files.mjs: one long-lived `docker …` child, requests answered by id. */
export class FilesChannel {
  readonly child: ChildProcessWithoutNullStreams;
  readonly ready: Promise<void>;
  readonly exited: Promise<number | null>;
  #next = 0;
  #pending = new Map<number, { resolve: (answer: Answer) => void; reject: (error: Error) => void }>();
  #stderr = '';
  constructor(dockerArgs: string[]) {
    this.child = spawn('docker', dockerArgs, { cwd: packageRoot, stdio: 'pipe' });
    const reader = new FrameReader();
    let ready!: () => void;
    let failed!: (error: Error) => void;
    this.ready = new Promise((resolve, reject) => {
      ready = resolve;
      failed = reject;
    });
    this.child.stderr.on('data', chunk => {
      this.#stderr = (this.#stderr + chunk).slice(-2000);
    });
    this.child.stdout.on('data', (chunk: Buffer) => {
      for (const frame of reader.push(chunk)) {
        if (frame.header.ready === 1) ready();
        else {
          const waiting = this.#pending.get(frame.header.id as number);
          this.#pending.delete(frame.header.id as number);
          waiting?.resolve(frame);
        }
      }
    });
    this.child.stdin.on('error', () => {});
    this.exited = new Promise(resolve =>
      this.child.on('close', code => {
        const error = Error(`files channel exited (${code}): ${this.#stderr}`);
        failed(error);
        for (const waiting of this.#pending.values()) waiting.reject(error);
        this.#pending.clear();
        resolve(code);
      }),
    );
    this.ready.catch(() => {});
  }
  request(header: FrameHeader, body?: Uint8Array): Promise<Answer> {
    const id = ++this.#next;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.child.stdin.write(encodeFrame({ id, ...header }, body));
    });
  }
  /** Sends bytes as they are, for protocol-violation tests. */
  raw(bytes: Uint8Array) {
    this.child.stdin.write(bytes);
  }
  async close() {
    this.child.stdin.end();
    await this.exited;
  }
}
