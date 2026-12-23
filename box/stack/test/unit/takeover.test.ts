import { describe, expect, it } from 'vitest';
import { inputCommand } from '../../src/console-input.ts';
import { NotInControl, TakeoverArbiter } from '../../src/takeover.ts';

describe('takeover arbiter', () => {
  it('lets exactly one side send input and records the handback', async () => {
    const arbiter = new TakeoverArbiter();
    arbiter.nextStep();
    arbiter.nextStep();
    expect(() => arbiter.assert('agent')).not.toThrow();
    expect(() => arbiter.assert('user')).toThrow(NotInControl);
    const handback = arbiter.nextHandback();
    expect(arbiter.takeover(1000)).toBe(true);
    expect(arbiter.takeover(1001)).toBe(false);
    expect(arbiter.takeoverStep).toBe(2);
    expect(() => arbiter.assert('agent')).toThrow(NotInControl);
    expect(() => arbiter.assert('user')).not.toThrow();
    arbiter.nextStep(); // the agent may advance its counter; the record keeps the interrupted step
    const record = arbiter.release('http://example.test/x', 5000);
    expect(record).toEqual({
      step: 2,
      url: 'http://example.test/x',
      tookOverAt: 1000,
      returnedAt: 5000,
      text: 'You took control at step 2 and returned it on http://example.test/x',
    });
    expect(await handback).toBe(record);
    expect(arbiter.controller).toBe('agent');
    expect(arbiter.takeoverStep).toBeUndefined();
    expect(arbiter.release('http://example.test/y')).toBeUndefined();
  });
});

describe('console input allowlist', () => {
  it('maps only the four input kinds to fixed CDP methods with bounded fields', () => {
    expect(
      inputCommand({
        kind: 'mouse',
        type: 'mousePressed',
        x: 1,
        y: 2,
        button: 'left',
        clickCount: 1,
        extra: 'dropped',
      }),
    ).toEqual([
      'Input.dispatchMouseEvent',
      { type: 'mousePressed', x: 1, y: 2, modifiers: 0, button: 'left', buttons: 0, clickCount: 1 },
    ]);
    expect(inputCommand({ kind: 'wheel', x: 1, y: 2, deltaY: 100 })[0]).toBe('Input.dispatchMouseEvent');
    expect(
      inputCommand({ kind: 'key', type: 'keyDown', key: 'a', code: 'KeyA', text: 'a', windowsVirtualKeyCode: 65 }),
    ).toEqual([
      'Input.dispatchKeyEvent',
      {
        type: 'keyDown',
        key: 'a',
        code: 'KeyA',
        modifiers: 0,
        windowsVirtualKeyCode: 65,
        text: 'a',
        unmodifiedText: 'a',
      },
    ]);
    expect(inputCommand({ kind: 'text', text: 'caf\u00e9' })).toEqual(['Input.insertText', { text: 'caf\u00e9' }]);
    for (const bad of [
      { kind: 'cdp', method: 'Runtime.evaluate' },
      { kind: 'mouse', type: 'mouseWheel', x: 1, y: 1 },
      { kind: 'mouse', type: 'mousePressed', x: -1, y: 1 },
      { kind: 'mouse', type: 'mousePressed', x: Number.NaN, y: 1 },
      { kind: 'key', type: 'keyDown', key: 'x'.repeat(33) },
      { kind: 'text', text: 'x'.repeat(4097) },
      { kind: 'mouse', type: 'mousePressed', x: 1, y: 1, modifiers: 16 },
    ])
      expect(() => inputCommand(bad)).toThrow();
  });
});
