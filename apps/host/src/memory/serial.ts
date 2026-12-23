// One memory edit at a time: consolidation, remember, forget and a checkpoint's writes queue on the same memory, so
// none of them reads a file, waits on a model, and writes over what another one wrote meanwhile.
import type { Memory } from './memory.ts';

const queues = new WeakMap<Memory, Promise<unknown>>();
/** How many serialized jobs on each memory are queued or running. */
const pending = new WeakMap<Memory, number>();

/** Runs `job` after every earlier serialized job on this memory has finished (whether it succeeded or not). */
export function serialized<T>(memory: Memory, job: () => Promise<T>): Promise<T> {
  pending.set(memory, (pending.get(memory) ?? 0) + 1);
  const run = (queues.get(memory) ?? Promise.resolve()).then(job).finally(() => {
    pending.set(memory, (pending.get(memory) ?? 1) - 1);
  });
  queues.set(
    memory,
    run.catch(() => {}),
  );
  return run;
}

/** Whether a serialized job on this memory is queued or running: one queued now would wait for it. */
export const memoryBusy = (memory: Memory): boolean => (pending.get(memory) ?? 0) > 0;
