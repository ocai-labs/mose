// A memory in a temporary directory and a scripted ObjectCaller (each hidden call takes the next value; an Error
// becomes a failed call), for the memory tests that run without a model.
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Memory } from '../../../src/memory/memory.ts';
import type { InboxEntry } from '../../../src/memory/store.ts';
import type { ObjectCall, ObjectCaller } from '../../../src/model/object.ts';

export const hasGit = spawnSync('git', ['--version'], { windowsHide: true }).status === 0;

export function memoryFixture(): { memory: Memory; logs: string[] } {
  const logs: string[] = [];
  const memory = new Memory(join(mkdtempSync(join(tmpdir(), 'mose-memory-')), 'memory'), undefined, line =>
    logs.push(line),
  );
  return { memory, logs };
}

export function scripted(...values: unknown[]): { objects: ObjectCaller; calls: ObjectCall<unknown>[] } {
  const calls: ObjectCall<unknown>[] = [];
  const objects: ObjectCaller = {
    async object<T>(call: ObjectCall<T>) {
      calls.push(call as ObjectCall<unknown>);
      if (!values.length) throw new Error('Unexpected model call');
      const value = values.shift();
      if (value instanceof Error) return { failed: true as const, reason: value.message };
      return { value: call.schema.parse(value) };
    },
  };
  return { objects, calls };
}

export function note(memory: Memory, text: string, extra: Partial<Omit<InboxEntry, 'raw'>> = {}): void {
  memory.store.appendInbox({
    at: '2026-10-19T00:00:00Z',
    trust: 'trusted',
    conversationId: 'main',
    turnId: 't1',
    itemId: `i${memory.store.readInbox().length}`,
    text,
    ...extra,
  });
}
