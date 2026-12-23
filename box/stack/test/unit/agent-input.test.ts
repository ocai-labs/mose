import { expect, it } from 'vitest';
import { agentInputCommand } from '../../src/console-input.ts';

it('derives agent key text/modifiers and preserves held drag state', () => {
  expect(agentInputCommand({ kind: 'key', type: 'keyDown', key: 'a' }, [], [])[1]).toMatchObject({
    text: 'a',
    modifiers: 0,
    windowsVirtualKeyCode: 65,
  });
  const chord = agentInputCommand({ kind: 'key', type: 'keyDown', key: 'a' }, ['Control'], [])[1];
  expect(chord).toMatchObject({ modifiers: 2, code: 'KeyA' });
  expect(chord).not.toHaveProperty('text');
  expect(agentInputCommand({ kind: 'key', type: 'keyDown', key: 'a' }, ['Shift'], [])[1]).toMatchObject({
    text: 'A',
    modifiers: 8,
  });
  expect(agentInputCommand({ kind: 'mouse', type: 'mouseMoved', x: 10, y: 20 }, [], ['left'])[1]).toMatchObject({
    buttons: 1,
  });
  expect(() => agentInputCommand({ kind: 'key', type: 'keyDown', key: 'l' }, ['Control'], [])).toThrow();
  expect(() => agentInputCommand({ kind: 'key', type: 'keyDown', key: 'F12' }, [], [])).toThrow();
});
