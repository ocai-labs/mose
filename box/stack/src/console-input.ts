// Input from either side, checked against a fixed allowlist and mapped to CDP. Clients never send raw CDP.
type Json = Record<string, unknown>;

/** A message the console refuses: the client gets `bad-message`. */
export class BadMessage extends Error {}

function number(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max)
    throw new BadMessage('bad number');
  return value;
}
export function string(value: unknown, max: number): string {
  if (typeof value !== 'string' || value.length > max) throw new BadMessage('bad string');
  return value;
}
function oneOf<T extends string>(value: unknown, options: readonly T[]): T {
  if (!options.includes(value as T)) throw new BadMessage('bad option');
  return value as T;
}

export function inputCommand(event: Json): [string, Json] {
  const modifiers = event.modifiers === undefined ? 0 : Math.trunc(number(event.modifiers, 0, 15));
  if (event.kind === 'mouse') {
    return [
      'Input.dispatchMouseEvent',
      {
        type: oneOf(event.type, ['mousePressed', 'mouseReleased', 'mouseMoved'] as const),
        x: number(event.x, 0, 10_000),
        y: number(event.y, 0, 10_000),
        modifiers,
        button: oneOf(event.button ?? 'none', ['none', 'left', 'middle', 'right'] as const),
        buttons: Math.trunc(number(event.buttons ?? 0, 0, 7)),
        clickCount: Math.trunc(number(event.clickCount ?? 0, 0, 3)),
      },
    ];
  }
  if (event.kind === 'wheel') {
    return [
      'Input.dispatchMouseEvent',
      {
        type: 'mouseWheel',
        x: number(event.x, 0, 10_000),
        y: number(event.y, 0, 10_000),
        deltaX: number(event.deltaX ?? 0, -10_000, 10_000),
        deltaY: number(event.deltaY ?? 0, -10_000, 10_000),
        modifiers,
      },
    ];
  }
  if (event.kind === 'key') {
    const text = event.text === undefined ? undefined : string(event.text, 8);
    return [
      'Input.dispatchKeyEvent',
      {
        type: oneOf(event.type, ['keyDown', 'keyUp', 'rawKeyDown', 'char'] as const),
        key: string(event.key ?? '', 32),
        code: string(event.code ?? '', 32),
        modifiers,
        windowsVirtualKeyCode: Math.trunc(number(event.windowsVirtualKeyCode ?? 0, 0, 255)),
        ...(text === undefined ? {} : { text, unmodifiedText: text }),
      },
    ];
  }
  if (event.kind === 'text') return ['Input.insertText', { text: string(event.text, 4096) }];
  throw new BadMessage('unknown input kind');
}

/** Agent keyboard state is derived here, never supplied as caller-chosen modifiers. */
export function agentInputCommand(event: Json, held: readonly string[], buttons: readonly string[]): [string, Json] {
  const command = { ...event };
  if (command.kind === 'mouse' && command.type === 'mouseMoved')
    command.buttons = buttons.reduce((bits, button) => bits | (button === 'left' ? 1 : button === 'right' ? 2 : 4), 0);
  if (command.kind === 'key') {
    const key = string(command.key, 32);
    if (
      !['keyDown', 'keyUp'].includes(String(command.type)) ||
      !(
        /^[a-zA-Z0-9]$/.test(key) ||
        [
          'Control',
          'Shift',
          'Enter',
          'Escape',
          'Space',
          'Tab',
          'Backspace',
          'Delete',
          'Home',
          'End',
          'PageUp',
          'PageDown',
          'ArrowLeft',
          'ArrowRight',
          'ArrowUp',
          'ArrowDown',
        ].includes(key)
      )
    )
      throw new BadMessage('unsupported agent key');
    if (
      command.type !== 'keyUp' &&
      ((held.includes('Control') && key.toLowerCase() !== 'a') || (key === 'Control' && held.length > 0))
    )
      throw new BadMessage('unsupported agent chord');
    const active = new Set(held);
    if (command.type === 'keyUp') active.delete(key);
    else active.add(key);
    command.modifiers = (active.has('Control') ? 2 : 0) | (active.has('Shift') ? 8 : 0);
    const codes: Record<string, number> = {
      Control: 17,
      Shift: 16,
      Enter: 13,
      Escape: 27,
      Space: 32,
      Tab: 9,
      Backspace: 8,
      Delete: 46,
      Home: 36,
      End: 35,
      PageUp: 33,
      PageDown: 34,
      ArrowLeft: 37,
      ArrowRight: 39,
      ArrowUp: 38,
      ArrowDown: 40,
    };
    command.windowsVirtualKeyCode = codes[key] ?? key.toUpperCase().charCodeAt(0);
    command.code = /^[a-zA-Z]$/.test(key) ? `Key${key.toUpperCase()}` : /^\d$/.test(key) ? `Digit${key}` : key;
    delete command.text;
    if (command.type === 'keyDown' && !active.has('Control') && (/^[a-zA-Z0-9]$/.test(key) || key === 'Space'))
      command.text = key === 'Space' ? ' ' : active.has('Shift') ? key.toUpperCase() : key;
  }
  return inputCommand(command);
}
