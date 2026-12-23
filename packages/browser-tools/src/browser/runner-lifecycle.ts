import type { EventEmitter } from 'node:events';

export interface RunnerLifecycleOptions {
  input: EventEmitter;
  output: EventEmitter;
  signals: EventEmitter;
  /** Attached at once so the stream flows (and can end) even before the runner is ready. */
  onData(chunk: Buffer): void;
  /** Release the browser connection; may hang on a dead CDP socket. */
  close(): Promise<void>;
  exit(code: number): void;
  code(): number;
  graceMs?: number;
}

/** The host owns the runner only through stdin. When it goes away (docker exec client killed,
 * EPIPE, signal), close the browser connection and exit even if a socket keeps the loop alive;
 * otherwise each restart leaves one more process inside the pids-limited container. */
export function superviseRunner(options: RunnerLifecycleOptions): { shutdown(code?: number): Promise<void> } {
  let stopping: Promise<void> | undefined;
  const shutdown = (code?: number) => {
    stopping ??= (async () => {
      const exitCode = code ?? options.code();
      const watchdog = setTimeout(() => options.exit(exitCode), options.graceMs ?? 3000);
      watchdog.unref?.();
      try {
        await options.close();
      } catch {
        /* Exit regardless. */
      }
      clearTimeout(watchdog);
      options.exit(exitCode);
    })();
    return stopping;
  };
  options.input.on('data', (chunk: Buffer | string) => options.onData(Buffer.from(chunk)));
  const onClosed = () => {
    void shutdown();
  };
  for (const event of ['end', 'close', 'error']) options.input.once(event, onClosed);
  options.output.once('error', () => {
    void shutdown(1);
  });
  for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT'])
    options.signals.once(signal, () => {
      void shutdown(1);
    });
  return { shutdown };
}
