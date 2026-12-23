import { expect, it, vi } from 'vitest';
import { agentLeaseReady, replyRef } from '../../src/console-rules.ts';
import { NotInControl, TakeoverArbiter } from '../../src/takeover.ts';

it('rejects a lease during takeover without waiting for handback or input release', async () => {
  const arbiter = new TakeoverArbiter();
  arbiter.takeover();
  const handback = vi.spyOn(arbiter, 'nextHandback');
  await expect(agentLeaseReady(arbiter, new Promise(() => {}))).rejects.toBeInstanceOf(NotInControl);
  expect(handback).not.toHaveBeenCalled();
  arbiter.release('https://fixture.test/');
  await expect(agentLeaseReady(arbiter, Promise.resolve())).resolves.toBeUndefined();
});

it('bounds a stuck input release to one second without granting a lease', async () => {
  vi.useFakeTimers();
  try {
    const arbiter = new TakeoverArbiter();
    const ready = agentLeaseReady(arbiter, new Promise(() => {}));
    const rejected = expect(ready).rejects.toBeInstanceOf(NotInControl);
    await vi.advanceTimersByTimeAsync(1000);
    await rejected;
    expect(arbiter.step).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it.each([false, true])('rechecks the epoch when takeover races input release (handed back: %s)', async handback => {
  const arbiter = new TakeoverArbiter();
  let release!: () => void;
  const ready = agentLeaseReady(
    arbiter,
    new Promise<void>(resolve => {
      release = resolve;
    }),
  );
  const rejected = expect(ready).rejects.toBeInstanceOf(NotInControl);
  arbiter.takeover();
  if (handback) arbiter.release('https://fixture.test/');
  release();
  await rejected;
});

it("echoes the host's numeric page ref on a direct reply and nothing else", () => {
  expect(replyRef({ t: 'ping', id: 'p1', ref: 3 })).toEqual({ ref: 3 });
  expect(replyRef({ t: 'ping', id: 'p1' })).toEqual({});
  expect(replyRef({ t: 'ping', ref: '3' })).toEqual({});
});
