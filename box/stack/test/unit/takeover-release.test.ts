import { expect, it, vi } from 'vitest';
import { createInputRelease, TakeoverArbiter } from '../../src/takeover.ts';

it('resolves a failed stopLoading gate, clears held input and permits user input and handback without unhandled rejections', async () => {
  const unhandled = vi.fn();
  process.on('unhandledRejection', unhandled);
  try {
    const arbiter = new TakeoverArbiter();
    arbiter.takeover();
    const heldKeys = new Map([['Control', { key: 'Control', type: 'keyDown' }]]);
    const heldButtons = new Set(['left']);
    const log = vi.fn();
    const call = vi.fn(async (method: string) => {
      if (method === 'Page.stopLoading') throw Error('browser unavailable');
    });
    const ready = createInputRelease({
      drain: Promise.resolve(),
      page: { sessionId: 'page' },
      call,
      heldKeys,
      heldButtons,
      log,
    });
    await expect(ready).resolves.toBeUndefined();
    expect(call.mock.calls.map(([method]) => method)).toEqual([
      'Page.stopLoading',
      'Input.dispatchKeyEvent',
      'Input.dispatchMouseEvent',
    ]);
    expect(heldKeys.size).toBe(0);
    expect(heldButtons.size).toBe(0);
    expect(log).toHaveBeenCalledWith('Browser unavailable while releasing agent input; cleared agent key state');
    // The console's user-input and release paths both await the same gate.
    const userAction = vi.fn();
    await ready;
    arbiter.assert('user');
    userAction();
    await ready;
    expect(arbiter.release('https://example.test/')).toBeDefined();
    expect(userAction).toHaveBeenCalledOnce();
    expect(arbiter.controller).toBe('agent');
    await new Promise(resolve => setImmediate(resolve));
    expect(unhandled).not.toHaveBeenCalled();
  } finally {
    process.off('unhandledRejection', unhandled);
  }
});

it('continues after each failed release and clears state even when drain or logging fails', async () => {
  const heldKeys = new Map([
    ['Shift', { key: 'Shift' }],
    ['Control', { key: 'Control' }],
  ]);
  const heldButtons = new Set(['left', 'right']);
  const call = vi.fn(() => Promise.reject(Error('offline')));
  await expect(
    createInputRelease({
      drain: Promise.reject(Error('drain failed')),
      page: { sessionId: 'page' },
      call,
      heldKeys,
      heldButtons,
      log: () => {
        throw Error('logger failed');
      },
    }),
  ).resolves.toBeUndefined();
  expect(call).toHaveBeenCalledTimes(5);
  expect(heldKeys.size).toBe(0);
  expect(heldButtons.size).toBe(0);
});
