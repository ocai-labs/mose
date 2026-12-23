// Regressions from the Google Flights trial (2026-10-19): string arguments, key names, console
// navigation timeouts and a latched control error. Element-id cases are in elements.test.ts.
import { describe, expect, it, vi } from 'vitest';
import { type BrowserControl, BrowserControlError } from '../../../src/browser/control.ts';
import { normalizeKey } from '../../../src/browser/keys.ts';
import { normalizeArgs } from '../../../src/browser/tool-schemas.ts';
import { NeedsUser } from '../../../src/contracts.ts';
import { dispatcher, setup, testUrl } from './fake.ts';

describe('argument coercion and errors', () => {
  it('accepts numeric strings and "x,y" points the way Codex sends them', () => {
    expect(normalizeArgs({ url: testUrl, coordinate: ['530', '569'] })).toEqual({
      url: testUrl,
      coordinate: [530, 569],
    });
    expect(normalizeArgs({ coordinate: ['685,432'] })).toEqual({ coordinate: [685, 432] });
    expect(normalizeArgs({ coordinate: '685, 432' })).toEqual({ coordinate: [685, 432] });
    expect(normalizeArgs({ coordinate: '[10 20]' })).toEqual({ coordinate: [10, 20] });
    expect(normalizeArgs({ coordinate: { x: '1.5', y: 2 } })).toEqual({ coordinate: [1.5, 2] });
    expect(normalizeArgs({ deltaX: '0', deltaY: '-330', duration: '1', count: '2', maxChars: '500' })).toEqual({
      deltaX: 0,
      deltaY: -330,
      duration: 1,
      count: 2,
      maxChars: 500,
    });
    expect(normalizeArgs({ element: 12, region: '0,0,100,50', start: null })).toEqual({
      element: 'e12',
      region: [0, 0, 100, 50],
    });
    // Text stays text, and non-numeric strings stay as they are for the schema to reject.
    expect(normalizeArgs({ text: '42', coordinate: ['left', 'top'] })).toEqual({
      text: '42',
      coordinate: ['left', 'top'],
    });
  });

  it('clicks and scrolls with string coordinates and deltas', async () => {
    const { session, fakes } = setup();
    const dispatch = dispatcher(session);
    await dispatch.submit('browser.click', { url: testUrl, coordinate: ['685', '432'] });
    expect(fakes[0]!.fake.mouse.click).toHaveBeenCalledWith(685, 432, { button: 'left', clickCount: 1 });
    await dispatch.submit('browser.scroll', { url: testUrl, coordinate: ['530', '569'], deltaY: '330', deltaX: 0 });
    expect(fakes[0]!.fake.mouse.wheel).toHaveBeenCalledWith(0, 330);
  });

  it.each([
    [
      { url: testUrl, coordinate: ['left', 'top'] },
      'Invalid browser_click arguments: coordinate must be two numbers [x, y] in CSS pixels, e.g. [530, 569]',
    ],
    [{ url: testUrl, coordinate: [1, 2, 3] }, 'coordinate must be two numbers [x, y]'],
    [{ coordinate: [1, 2] }, 'url must be the current page URL string'],
    [{ url: testUrl, element: 'button-1' }, 'element must be an element id from browser_snapshot, e.g. "e12"'],
    [
      { url: testUrl, selector: '#buy', x: 1 },
      'unknown field selector, x; allowed fields: url, element, coordinate, action, start, button, count',
    ],
  ])('names the wrong field and what it expects: %j', async (args, message) => {
    const { session } = setup();
    await expect(dispatcher(session).submit('browser.click', args)).rejects.toThrow(message);
  });

  it('never echoes argument values or odd field names in the error', async () => {
    const { session } = setup();
    const error = await dispatcher(session)
      .submit('browser.type', { url: testUrl, text: 7, 'secret value"': 'password123' })
      .then(
        () => new Error('accepted'),
        (e: Error) => e,
      );
    expect(error.message).toBe(
      'Invalid browser_type arguments: text must be a string; allowed fields: url, text, element',
    );
  });
});

describe('page keys', () => {
  it.each([
    ['ESC', 'Escape'],
    ['esc', 'Escape'],
    ['Esc', 'Escape'],
    ['escape', 'Escape'],
    ['RETURN', 'Enter'],
    ['return', 'Enter'],
    ['enter', 'Enter'],
    ['TAB', 'Tab'],
    ['space', 'Space'],
    [' ', 'Space'],
    ['page_down', 'PageDown'],
    ['PgUp', 'PageUp'],
    ['DEL', 'Delete'],
    ['arrow left', 'ArrowLeft'],
    ['DOWN', 'ArrowDown'],
    ['CTRL+A', 'Control+A'],
    ['ctrl+a', 'Control+a'],
    ['shift+tab', 'Shift+Tab'],
    ['A', 'A'],
    ['z', 'z'],
  ])('%j is %s', (text, key) => expect(normalizeKey(text)).toBe(key));

  it('lists the allowed keys when a key is not allowed', () => {
    for (const key of ['F12', 'Alt+Left', 'Meta+o', 'Control+v', 'Control+Shift+a', 'PrintScreen', 'ab']) {
      expect(() => normalizeKey(key)).toThrow(
        'Unsupported page key; use one of Enter, Escape, Space, Tab, Backspace, Delete, Home, End, PageUp, PageDown, ArrowLeft, ArrowRight, ArrowUp, ArrowDown, a single letter or digit, Shift+<key>, or Control+a',
      );
    }
  });

  it('presses "ESC" through the console as Escape', async () => {
    const commands: Record<string, unknown>[] = [];
    const { session } = setup({
      control: {
        run: work => work(),
        action: async (_url, command) => {
          commands.push(command);
        },
      },
    });
    await dispatcher(session).submit('browser.key', { url: testUrl, text: 'ESC' });
    expect(commands).toEqual([
      { kind: 'key', type: 'keyDown', key: 'Escape' },
      { kind: 'key', type: 'keyUp', key: 'Escape' },
    ]);
  });
});

describe('navigation completion', () => {
  const console = (move: () => Promise<unknown>, error?: Error): BrowserControl => ({
    run: work => work(),
    action: vi.fn(async () => {
      await move();
      if (error) throw error;
    }),
  });

  it('counts a console timeout as done when the tab loaded a new document (a script redirect replaced the loader)', async () => {
    let move!: () => Promise<unknown>;
    const { session, fakes } = setup({
      control: console(() => move(), new BrowserControlError('Browser console: navigation timed out')),
    });
    const fake = fakes[0]!.fake;
    move = () => fake.goto('https://fixture.test/form?replaced=1');
    const result = await dispatcher(session).submit('browser.navigate', { url: 'https://fixture.test/replace' });
    expect(result.values[0]).toEqual({ url: 'https://fixture.test/form?replaced=1', title: 'Fixture' });
  });

  it('reports a still-loading tab as a tool error naming the host, not as a broken browser', async () => {
    const { session, fakes } = setup({
      control: console(async () => {}, new BrowserControlError('Browser console: navigation timed out')),
    });
    fakes[0]!.fake.waitForLoadState.mockRejectedValue(
      Object.assign(new Error('Timeout 2000ms exceeded'), { name: 'TimeoutError' }),
    );
    await expect(dispatcher(session).submit('browser.navigate', { url: 'https://slow.fixture.test/' })).rejects.toThrow(
      'Navigation to slow.fixture.test is still loading after 15 s; call browser_wait',
    );
  });

  it('reads the replacing document when a page redirects itself right after DOMContentLoaded', async () => {
    let move!: () => Promise<unknown>;
    const { session, fakes } = setup({ control: console(() => move()) });
    const fake = fakes[0]!.fake;
    move = () => fake.goto('https://fixture.test/replace');
    fake.evaluate.mockImplementationOnce(async () => {
      await fake.goto('https://fixture.test/form?replaced=1');
      throw new Error('Execution context was destroyed');
    });
    const result = await dispatcher(session).submit('browser.navigate', { url: 'https://fixture.test/replace' });
    expect(result.values[0]).toEqual({ url: 'https://fixture.test/form?replaced=1', title: 'Fixture' });
  });

  it('does not fail a navigation whose DOMContentLoaded is slow after the console reported it', async () => {
    let move!: () => Promise<unknown>;
    const { session, fakes } = setup({ control: console(() => move()) });
    const fake = fakes[0]!.fake;
    move = () => fake.goto('https://fixture.test/slow');
    fake.waitForLoadState.mockRejectedValueOnce(
      Object.assign(new Error('Timeout 15000ms exceeded'), { name: 'TimeoutError' }),
    );
    const result = await dispatcher(session).submit('browser.navigate', { url: 'https://fixture.test/slow' });
    expect(result.values[0]).toEqual({ url: 'https://fixture.test/slow', title: 'Fixture' });
  });
});

describe('console failures', () => {
  it('does not latch a console failure: the next call takes a new lease and works', async () => {
    let fail = true;
    const control: BrowserControl = {
      run: work => work(),
      action: vi.fn(async () => {
        if (fail) {
          fail = false;
          throw new BrowserControlError('Browser console: control request failed');
        }
      }),
    };
    const { session } = setup({ control });
    const dispatch = dispatcher(session);
    await expect(dispatch.submit('browser.click', { url: testUrl, coordinate: [5, 5] })).rejects.toBeInstanceOf(
      BrowserControlError,
    );
    expect((await dispatch.submit('browser.snapshot', { url: testUrl })).values[0]).toMatchObject({ url: testUrl });
    await dispatch.submit('browser.click', { url: testUrl, coordinate: [5, 5] });
    expect(control.action).toHaveBeenCalledTimes(4); // failed move, then move, press, release
  });

  it('still latches NeedsUser from the console until the trusted handback', async () => {
    const control: BrowserControl = {
      run: work => work(),
      action: vi.fn(async () => {
        throw new NeedsUser('unexpected', 'revoked', { control: 'revoked' });
      }),
    };
    const { session } = setup({ control });
    const dispatch = dispatcher(session);
    await expect(dispatch.submit('browser.click', { url: testUrl, coordinate: [5, 5] })).rejects.toBeInstanceOf(
      NeedsUser,
    );
    await expect(dispatch.submit('browser.read_page', { url: testUrl })).rejects.toBeInstanceOf(NeedsUser);
    expect(control.action).toHaveBeenCalledOnce();
    session.resumeAfterUser();
    await dispatch.submit('browser.read_page', { url: testUrl });
  });
});
