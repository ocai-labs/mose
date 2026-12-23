// The keys a browser_key call may press: page keys only, never browser chrome, clipboard, settings or devtools.
import { BrowserToolError } from './elements.ts';

/** Keys operate on page elements only; browser chrome, clipboard, settings and devtools
 * shortcuts are excluded.
 * Names are case-insensitive with common aliases; single letters keep their case.
 */
const PAGE_KEYS = [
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
];
const KEY_ALIASES: Record<string, string> = {
  ...Object.fromEntries(PAGE_KEYS.map(key => [key.toLowerCase(), key])),
  return: 'Enter',
  esc: 'Escape',
  spacebar: 'Space',
  bksp: 'Backspace',
  del: 'Delete',
  pgup: 'PageUp',
  pgdn: 'PageDown',
  left: 'ArrowLeft',
  right: 'ArrowRight',
  up: 'ArrowUp',
  down: 'ArrowDown',
  ctrl: 'Control',
  control: 'Control',
  shift: 'Shift',
};
export function normalizeKey(text: string): string {
  const parts = (text === ' ' || text === '+' ? [text] : text.split('+')).map(part => {
    if (/^[a-zA-Z0-9]$/.test(part)) return part;
    if (part === ' ') return 'Space';
    return (
      KEY_ALIASES[
        part
          .trim()
          .toLowerCase()
          .replace(/[\s_-]/g, '')
      ] ?? part
    );
  });
  const key = parts.pop()!;
  if (
    parts.some(part => !['Control', 'Shift'].includes(part)) ||
    new Set(parts).size !== parts.length ||
    (parts.includes('Control') && (key.toLowerCase() !== 'a' || parts.length !== 1)) ||
    !(/^[a-zA-Z0-9]$/.test(key) || PAGE_KEYS.includes(key))
  ) {
    throw new BrowserToolError(
      `Unsupported page key; use one of ${PAGE_KEYS.join(', ')}, a single letter or digit, Shift+<key>, or Control+a`,
    );
  }
  return [...parts, key].join('+');
}
