// The browser lease, first come first served: one conversation's turn at a time, a queue in
// order, the busy answer after the timeout naming who has the browser, calls of one turn let through together, and
// the lease kept for a conversation the browser waits in.
import { describe, expect, it } from 'vitest';
import { TurnBrowserLease } from '../../src/browser/lease.ts';

const titles: Record<string, string> = { a: 'Plan the Kyoto trip', b: 'Shop order', main: 'Main chat' };
const lease = () => new TurnBrowserLease(conversation => titles[conversation] ?? conversation);

/** Whether the promise has settled yet, and how. */
function track(promise: Promise<void>) {
  const state: { done?: 'ok' | 'failed'; error?: Error } = {};
  promise.then(
    () => {
      state.done = 'ok';
    },
    (error: Error) => {
      state.done = 'failed';
      state.error = error;
    },
  );
  return state;
}
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

describe('the browser lease', () => {
  it('queues a second conversation until the first turn ends, then lets it through', async () => {
    const l = lease();
    await l.acquire({ conversation: 'a', turn: 'a1' });
    // The same turn again goes at once.
    await l.acquire({ conversation: 'a', turn: 'a1' });
    const b = track(l.acquire({ conversation: 'b', turn: 'b1' }));
    const main = track(l.acquire({ conversation: 'main', turn: 'm1' }));
    await tick();
    expect(b.done).toBeUndefined();
    expect(l.holder).toBe('a');
    l.release({ conversation: 'a', turn: 'a1' });
    await tick();
    expect(b.done).toBe('ok');
    expect(main.done).toBeUndefined();
    expect(l.holder).toBe('b');
    l.release({ conversation: 'b', turn: 'b1' });
    await tick();
    expect(main.done).toBe('ok');
  });

  it('answers a call that waited past the timeout with the title of the conversation that has the browser', async () => {
    const l = lease();
    await l.acquire({ conversation: 'a', turn: 'a1' });
    const b = track(l.acquire({ conversation: 'b', turn: 'b1' }, 20));
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(b.done).toBe('failed');
    expect(b.error?.message).toBe(
      'The browser is in use by “Plan the Kyoto trip”. Try again later or work on something else.',
    );
    // The timed-out call left the queue: the browser goes to nobody when a ends.
    l.release({ conversation: 'a', turn: 'a1' });
    expect(l.holder).toBeUndefined();
  });

  it('lets several queued calls of one turn through together', async () => {
    const l = lease();
    await l.acquire({ conversation: 'a', turn: 'a1' });
    const calls = [1, 2, 3].map(() => track(l.acquire({ conversation: 'b', turn: 'b1' })));
    const other = track(l.acquire({ conversation: 'main', turn: 'm1' }));
    l.release({ conversation: 'a', turn: 'a1' });
    await tick();
    expect(calls.map(call => call.done)).toEqual(['ok', 'ok', 'ok']);
    expect(other.done).toBeUndefined();
  });

  it('refuses the queued calls of a turn that ended', async () => {
    const l = lease();
    await l.acquire({ conversation: 'a', turn: 'a1' });
    const b = track(l.acquire({ conversation: 'b', turn: 'b1' }));
    l.release({ conversation: 'b', turn: 'b1' });
    await tick();
    expect(b.done).toBe('failed');
    expect(l.holder).toBe('a');
  });

  it('keeps the browser for a conversation it waits in, for that conversation’s next turn', async () => {
    const l = lease();
    await l.acquire({ conversation: 'a', turn: 'a1' });
    const b = track(l.acquire({ conversation: 'b', turn: 'b1' }));
    l.release({ conversation: 'a', turn: 'a1' }, { keep: true });
    await tick();
    expect(b.done).toBeUndefined();
    expect(l.holder).toBe('a');
    // The turn the handback starts takes it over, and frees it when it ends.
    await l.acquire({ conversation: 'a', turn: 'a2' });
    l.release({ conversation: 'a', turn: 'a2' });
    await tick();
    expect(b.done).toBe('ok');
  });

  it('lets a kept browser go when that conversation has no turn running, but not one a turn holds', async () => {
    const l = lease();
    await l.acquire({ conversation: 'a', turn: 'a1' });
    const b = track(l.acquire({ conversation: 'b', turn: 'b1' }));
    // A turn holds it: nothing changes.
    l.releaseKept('a');
    await tick();
    expect(l.holder).toBe('a');
    l.release({ conversation: 'a', turn: 'a1' }, { keep: true });
    l.releaseKept('a');
    await tick();
    expect(b.done).toBe('ok');
    expect(l.holder).toBe('b');
  });
});
