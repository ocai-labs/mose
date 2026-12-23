import { afterEach, describe, expect, it, vi } from 'vitest';
import { type BrowserControl, BrowserControlError } from '../../../src/browser/control.ts';
import { SignInPageError } from '../../../src/browser/detection.ts';
import { type ElementRecord, pageElementsHelper } from '../../../src/browser/elements.ts';
import { NeedsUser } from '../../../src/contracts.ts';
import { dispatcher, setup, testUrl } from './fake.ts';

function record(overrides: Partial<ElementRecord> = {}): ElementRecord {
  return {
    path: [1, 0],
    role: 'button',
    name: 'Continue',
    rect: { x: 20, y: 30, width: 80, height: 40 },
    viewport: { width: 1280, height: 711 },
    hit: true,
    ...overrides,
  };
}
function snapshotValue(value: unknown) {
  return value as {
    url: string;
    title: string;
    elements: { id: string; role: string; name: string; type?: string; empty?: boolean }[];
    truncated: boolean;
  };
}

describe('element snapshot and input', () => {
  it('returns compact page metadata and no paths or geometry', async () => {
    const { session, fakes } = setup();
    fakes[0]!.fake.elements.push(
      record(),
      record({ path: [1, 1], role: 'textbox', name: 'Email', type: 'email', empty: false }),
    );
    const response = await dispatcher(session).submit('browser.snapshot', { url: testUrl });
    expect(response.values[0]).toMatchObject({
      url: testUrl,
      title: 'Fixture',
      truncated: false,
      elements: [
        { id: 'e1', role: 'button', name: 'Continue' },
        { id: 'e2', role: 'textbox', name: 'Email', type: 'email', empty: false },
      ],
    });
    expect(JSON.stringify(response)).not.toMatch(/path|rect|viewport|valueOf/);
  });

  it('bounds element count and total UTF-8 output, and marks truncation', async () => {
    const { session, fakes } = setup();
    for (let i = 0; i < 400; i++) fakes[0]!.fake.elements.push(record({ path: [i], name: '\u00e9'.repeat(120) }));
    const response = await dispatcher(session).submit('browser.snapshot', { url: testUrl });
    const value = snapshotValue(response.values[0]);
    expect(value.truncated).toBe(true);
    expect(value.elements.length).toBeLessThanOrEqual(300);
    expect(Buffer.byteLength(JSON.stringify(value))).toBeLessThanOrEqual(32_768);
  });

  it('clicks and focuses/types through console actions, re-reading after a wheel scroll', async () => {
    const commands: Record<string, unknown>[] = [];
    const target = record({ rect: { x: 20, y: 1300, width: 80, height: 40 }, hit: false });
    const control: BrowserControl = {
      run: action => action(),
      action: vi.fn(async (_url, command) => {
        commands.push(command);
        if (command.kind === 'wheel') {
          target.rect.y = 30;
          target.hit = true;
        }
      }),
    };
    const { session, fakes } = setup({ control });
    fakes[0]!.fake.elements.push(target);
    const dispatch = dispatcher(session);
    await dispatch.submit('browser.snapshot', { url: testUrl });
    await dispatch.submit('browser.click', { url: testUrl, element: 'e1' });
    expect(commands).toEqual([
      expect.objectContaining({ kind: 'wheel', deltaY: 964.5 }),
      { kind: 'mouse', type: 'mouseMoved', x: 60, y: 50 },
      expect.objectContaining({ kind: 'mouse', type: 'mousePressed', x: 60, y: 50 }),
      expect.objectContaining({ kind: 'mouse', type: 'mouseReleased', x: 60, y: 50 }),
    ]);
    await dispatch.submit('browser.type', { url: testUrl, element: 'e1', text: 'hello' });
    expect(commands.slice(-4)).toEqual([
      expect.objectContaining({ type: 'mouseMoved' }),
      expect.objectContaining({ type: 'mousePressed' }),
      expect.objectContaining({ type: 'mouseReleased' }),
      { kind: 'text', text: 'hello' },
    ]);
    const fake = fakes[0]!.fake;
    for (const fn of [...Object.values(fake.mouse), ...Object.values(fake.keyboard)]) expect(fn).not.toHaveBeenCalled();
    // Geometry is re-read from the held node: no page-wide re-match.
    expect(
      fake.evaluateHandle.mock.calls.filter(([, arg]) => (arg as { role?: string } | undefined)?.role),
    ).toHaveLength(0);
  });

  it.each(['role', 'type', 'removed', 'navigation', 'same-url navigation'] as const)(
    'rejects a stale element after %s',
    async change => {
      const { session, fakes } = setup();
      const fake = fakes[0]!.fake;
      const target = record();
      fake.elements.push(target);
      const dispatch = dispatcher(session);
      await dispatch.submit('browser.snapshot', { url: testUrl });
      if (change === 'removed') fake.elements.length = 0;
      else if (change === 'navigation' || change === 'same-url navigation')
        await fake.goto(change === 'navigation' ? `${testUrl}?new` : testUrl);
      else target[change] = 'changed';
      await expect(dispatch.submit('browser.click', { url: fake.url(), element: 'e1' })).rejects.toThrow(
        change.includes('navigation')
          ? 'stale element e1: the tab loaded a new document'
          : 'stale element e1: it is no longer on the page',
      );
      expect(fake.mouse.click).not.toHaveBeenCalled();
    },
  );

  it('says an id is from an earlier document after a tool call saw the navigation', async () => {
    const { session, fakes } = setup();
    const fake = fakes[0]!.fake;
    fake.elements.push(record());
    const dispatch = dispatcher(session);
    await dispatch.submit('browser.snapshot', { url: testUrl });
    await dispatch.submit('browser.navigate', { url: `${testUrl}?next` });
    await expect(dispatch.submit('browser.click', { url: fake.url(), element: 'e1' })).rejects.toThrow(
      'stale element e1: it came from an earlier document',
    );
  });

  it('keeps clicking the same node when its name changes (live prices) and the URL changes in place', async () => {
    const { session, fakes } = setup();
    const fake = fakes[0]!.fake;
    const target = record({ name: 'Fare from $120' });
    fake.elements.push(target);
    const dispatch = dispatcher(session);
    await dispatch.submit('browser.snapshot', { url: testUrl });
    target.name = 'Fare from $127';
    fake.pushState('/form?tfs=1');
    fake.pushState('/form?tfs=1'); // pushState, then a same-URL replaceState
    // The model still sends the URL from its snapshot.
    const result = await dispatch.submit('browser.click', { url: testUrl, element: 'e1' });
    expect(fake.mouse.click).toHaveBeenCalledOnce();
    expect(result.values[0]).toEqual({ url: 'https://fixture.test/form?tfs=1', title: 'Fixture' });
  });

  it('follows a node that a re-render replaced, by its unique role and name, even on a page over the snapshot cap', async () => {
    const { session, fakes } = setup();
    const fake = fakes[0]!.fake;
    for (let i = 0; i < 350; i++)
      fake.elements.push(record({ name: `Filler ${i}`, rect: { x: 20, y: 30 + i, width: 80, height: 1 } }));
    fake.elements.splice(5, 0, record({ name: 'Nonstop 3' }));
    const dispatch = dispatcher(session);
    const shot = snapshotValue((await dispatch.submit('browser.snapshot', { url: testUrl })).values[0]);
    const id = shot.elements.find(element => element.name === 'Nonstop 3')!.id;
    // A framework rebuilds the list: a new node with the same name, somewhere else.
    fake.elements.splice(5, 1);
    fake.elements.push(record({ name: 'Nonstop 3', rect: { x: 200, y: 300, width: 80, height: 40 } }));
    await dispatch.submit('browser.click', { url: testUrl, element: id });
    expect(fake.mouse.move).toHaveBeenCalledWith(240, 320);
    expect(fake.mouse.click).toHaveBeenCalledOnce();
    // The followed node is held from now on.
    await dispatch.submit('browser.click', { url: testUrl, element: id });
    expect(
      fake.evaluateHandle.mock.calls.filter(([, arg]) => (arg as { role?: string } | undefined)?.role),
    ).toHaveLength(1);
  });

  it.each(['ambiguous', 'unnamed'] as const)('stays stale when the replaced element is %s', async kind => {
    const { session, fakes } = setup();
    const fake = fakes[0]!.fake;
    fake.elements.push(record(kind === 'unnamed' ? { name: '' } : {}));
    const dispatch = dispatcher(session);
    await dispatch.submit('browser.snapshot', { url: testUrl });
    fake.elements.length = 0;
    fake.elements.push(record(kind === 'unnamed' ? { name: '' } : {}));
    if (kind === 'ambiguous') fake.elements.push(record({ path: [1, 2] }));
    await expect(dispatch.submit('browser.click', { url: testUrl, element: 'e1' })).rejects.toThrow('stale element e1');
    expect(fake.mouse.click).not.toHaveBeenCalled();
  });

  it('gives the same node the same id in every snapshot and rejects never-issued ids', async () => {
    const { session, fakes } = setup();
    const fake = fakes[0]!.fake;
    const kept = record();
    fake.elements.push(kept, record({ name: 'Other' }));
    const dispatch = dispatcher(session);
    await dispatch.submit('browser.snapshot', { url: testUrl });
    await expect(dispatch.submit('browser.type', { url: testUrl, element: 'e999', text: 'x' })).rejects.toThrow(
      'Unknown element e999 id',
    );
    fake.elements.splice(1, 1, record({ name: 'New' }));
    const second = snapshotValue((await dispatch.submit('browser.snapshot', { url: testUrl })).values[0]);
    expect(second.elements.map(element => element.id)).toEqual(['e1', 'e3']);
    await dispatch.submit('browser.click', { url: testUrl, element: 'e1' });
    await expect(dispatch.submit('browser.click', { url: testUrl, element: 'e2' })).rejects.toThrow('stale element e2');
  });

  it('clicks a visible part of the element when a badge covers its centre', async () => {
    const { session, fakes } = setup();
    const fake = fakes[0]!.fake;
    fake.elements.push(record({ point: { x: 40, y: 50 } }));
    const dispatch = dispatcher(session);
    await dispatch.submit('browser.snapshot', { url: testUrl });
    await dispatch.submit('browser.click', { url: testUrl, element: 'e1' });
    expect(fake.mouse.move).toHaveBeenCalledWith(40, 50);
    expect(fake.mouse.wheel).not.toHaveBeenCalled();
    expect(fake.mouse.click).toHaveBeenCalledWith(40, 50, { button: 'left', clickCount: 1 });
  });

  it('stops wheeling when the element does not move, after trying mid-viewport', async () => {
    const commands: Record<string, unknown>[] = [];
    const { session, fakes } = setup({
      control: {
        run: work => work(),
        action: async (_url, command) => {
          commands.push(command);
        },
      },
    });
    fakes[0]!.fake.elements.push(record({ rect: { x: 20, y: 2000, width: 80, height: 40 }, hit: false }));
    const dispatch = dispatcher(session);
    await dispatch.submit('browser.snapshot', { url: testUrl });
    await expect(dispatch.submit('browser.click', { url: testUrl, element: 'e1' })).rejects.toThrow(
      'Could not scroll element e1 into view',
    );
    expect(commands.map(command => [command.x, command.y])).toEqual([
      [60, 710],
      [640, 355.5],
      [640, 355.5],
    ]);
  });

  it('says when the element is covered instead of scrolling forever', async () => {
    const { session, fakes } = setup();
    const fake = fakes[0]!.fake;
    fake.elements.push(record({ hit: false }));
    const dispatch = dispatcher(session);
    await dispatch.submit('browser.snapshot', { url: testUrl });
    await expect(dispatch.submit('browser.click', { url: testUrl, element: 'e1' })).rejects.toThrow(
      'covered by another element',
    );
    expect(fake.mouse.wheel).toHaveBeenCalledOnce();
    expect(fake.mouse.click).not.toHaveBeenCalled();
    // The element is on screen sideways: no horizontal wheel, which Chromium would treat as history back.
    expect(fake.mouse.wheel).toHaveBeenCalledWith(0, expect.any(Number));
  });

  it('preserves takeover when focusing by element', async () => {
    let inputs = 0;
    const { session, fakes } = setup({
      control: {
        run: action => action(),
        action: async () => {
          if (++inputs === 2) throw new NeedsUser('unexpected', 'takeover');
        },
      },
    });
    fakes[0]!.fake.elements.push(record());
    const dispatch = dispatcher(session);
    await dispatch.submit('browser.snapshot', { url: testUrl });
    await expect(dispatch.submit('browser.type', { url: testUrl, element: 'e1', text: 'x' })).rejects.toBeInstanceOf(
      NeedsUser,
    );
    expect(inputs).toBe(2);
    expect(fakes[0]!.fake.keyboard.insertText).not.toHaveBeenCalled();
  });

  it('does not type into another document if the focus click navigates', async () => {
    let navigate!: () => Promise<unknown>;
    const commands: Record<string, unknown>[] = [];
    const { session, fakes } = setup({
      control: {
        run: work => work(),
        action: async (_url, command) => {
          commands.push(command);
          if (command.type === 'mouseReleased') await navigate();
        },
      },
    });
    const fake = fakes[0]!.fake;
    fake.elements.push(record());
    navigate = () => fake.goto(`${testUrl}?new`);
    const dispatch = dispatcher(session);
    await dispatch.submit('browser.snapshot', { url: testUrl });
    await expect(dispatch.submit('browser.type', { url: testUrl, element: 'e1', text: 'x' })).rejects.toThrow(
      'stale element',
    );
    expect(commands.some(command => command.kind === 'text')).toBe(false);
  });

  it('types after a focus click that only changes the URL in place', async () => {
    const commands: Record<string, unknown>[] = [];
    const { session, fakes } = setup({
      control: {
        run: work => work(),
        action: async (_url, command) => {
          commands.push(command);
          if (command.type === 'mouseReleased') fake.pushState('/form?focused');
        },
      },
    });
    const fake = fakes[0]!.fake;
    fake.elements.push(record({ role: 'textbox', name: 'From' }));
    const dispatch = dispatcher(session);
    await dispatch.submit('browser.snapshot', { url: testUrl });
    await dispatch.submit('browser.type', { url: testUrl, element: 'e1', text: 'SFO' });
    expect(commands.at(-1)).toEqual({ kind: 'text', text: 'SFO' });
  });

  it('checks for changes caused by hover before pressing the mouse', async () => {
    const target = record();
    const commands: Record<string, unknown>[] = [];
    const { session, fakes } = setup({
      control: {
        run: work => work(),
        action: async (_url, command) => {
          // Hover keeps moving the element away from the pointer.
          commands.push(command);
          if (command.type === 'mouseMoved') target.rect = { ...target.rect, x: target.rect.x + 300 };
        },
      },
    });
    fakes[0]!.fake.elements.push(target);
    const dispatch = dispatcher(session);
    await dispatch.submit('browser.snapshot', { url: testUrl });
    await expect(dispatch.submit('browser.click', { url: testUrl, element: 'e1' })).rejects.toThrow('stale element');
    expect(commands.map(command => command.type)).toEqual(['mouseMoved', 'mouseMoved']);
  });

  it('rejects mixing element ids with coordinates or non-click mouse actions', async () => {
    const { session, fakes } = setup();
    fakes[0]!.fake.elements.push(record());
    const dispatch = dispatcher(session);
    await dispatch.submit('browser.snapshot', { url: testUrl });
    for (const args of [{ coordinate: [10, 10] }, { action: 'move' }, { action: 'drag', start: [10, 10] }]) {
      await expect(dispatch.submit('browser.click', { url: testUrl, element: 'e1', ...args })).rejects.toThrow(
        'Element click',
      );
    }
    expect(fakes[0]!.fake.mouse.click).not.toHaveBeenCalled();
  });
});

describe('navigation recovery', () => {
  it('reports a sign-in page without latching, and still checks it as a destination', async () => {
    const { session, fakes } = setup({ urls: ['https://fixture.test/login'] });
    const dispatch = dispatcher(session);
    // Reading a sign-in page works and says what it is; going to one is still reported as a sign-in page.
    const { values } = await dispatch.submit('browser.read_page', { url: fakes[0]!.fake.url() });
    expect(values[0]).toMatchObject({ signInPage: true, hint: expect.stringContaining('call browser_login') });
    expect(values[0]).toMatchObject({ hint: expect.stringContaining('Never type a password yourself') });
    expect(session.needsUser).toBeUndefined();
    await dispatch.submit('browser.navigate', { url: testUrl });
    await expect(dispatch.submit('browser.navigate', { url: 'https://fixture.test/login' })).rejects.toBeInstanceOf(
      SignInPageError,
    );
    expect(session.needsUser).toBeUndefined();
  });

  it.each(['browser.type', 'browser.key'])('%s does not act on a sign-in page', async name => {
    const login = 'https://fixture.test/login';
    const { session, fakes } = setup({ urls: [login] });
    const dispatch = dispatcher(session);
    await expect(dispatch.submit(name, { url: login, text: 'x' })).rejects.toBeInstanceOf(SignInPageError);
    expect(session.needsUser).toBeUndefined();
    expect(fakes[0]!.fake.mouse.click).not.toHaveBeenCalled();
    expect(fakes[0]!.fake.keyboard.insertText).not.toHaveBeenCalled();
    expect(fakes[0]!.fake.keyboard.press).not.toHaveBeenCalled();
  });

  it.each([
    'browser.read_page',
    'browser.snapshot',
    'browser.click',
    'browser.scroll',
    'browser.wait',
    'browser.screenshot',
  ])('%s looks at or points on a sign-in page without typing', async name => {
    const login = 'https://fixture.test/login';
    const { session, fakes } = setup({ urls: [login] });
    const dispatch = dispatcher(session);
    const { values } = await dispatch.submit(name, {
      url: login,
      ...(name === 'browser.scroll' ? { deltaX: 0, deltaY: 1 } : {}),
      ...(name === 'browser.wait' ? { duration: 0 } : {}),
    });
    // A screenshot is the page itself; every other result names the sign-in page and the way through it.
    if (name !== 'browser.screenshot')
      expect(values[0]).toMatchObject({ signInPage: true, hint: expect.stringContaining('call browser_login') });
    expect(session.needsUser).toBeUndefined();
    expect(fakes[0]!.fake.keyboard.insertText).not.toHaveBeenCalled();
    expect(fakes[0]!.fake.keyboard.press).not.toHaveBeenCalled();
  });

  it('allows back, tab listing and switching away from a sign-in page', async () => {
    const login = 'https://fixture.test/login';
    const { session, fakes } = setup({ urls: [login, testUrl] });
    const dispatch = dispatcher(session);
    await dispatch.submit('browser.read_page', { url: login });
    await dispatch.submit('browser.tab_list', {});
    await dispatch.submit('browser.tab_switch', { url: testUrl, tabId: 'tab-2' });
    await expect(dispatch.submit('browser.tab_switch', { url: login, tabId: 'tab-1' })).rejects.toBeInstanceOf(
      SignInPageError,
    );
    fakes[0]!.fake.goBack.mockImplementation(async () => {
      await fakes[0]!.fake.goto(testUrl);
      return null;
    });
    await dispatch.submit('browser.back', { url: login });
    expect(session.needsUser).toBeUndefined();
  });

  it.each(['navigate', 'back'])(
    'recovers with %s from an error document through console actions without reading it',
    async kind => {
      const errorUrl = 'chrome-error://chromewebdata/';
      let move!: () => Promise<unknown>;
      const action = vi.fn(async () => {
        await move();
      });
      const { session, fakes } = setup({ urls: [errorUrl], control: { run: work => work(), action } });
      const fake = fakes[0]!.fake;
      move = () => fake.goto(testUrl);
      await dispatcher(session).submit(`browser.${kind}`, { url: kind === 'navigate' ? testUrl : errorUrl });
      expect(action).toHaveBeenCalledWith(errorUrl, kind === 'navigate' ? { kind, url: testUrl } : { kind });
      expect(fake.evaluate).toHaveBeenCalledTimes(1); // destination evidence only
      expect(fake.goto).toHaveBeenCalledTimes(1);
      expect(session.currentUrl).toBe(testUrl);
    },
  );

  it('retries after a failed console navigation without latching a fatal error', async () => {
    let move!: () => Promise<unknown>;
    let first = true;
    const { session, fakes } = setup({
      control: {
        run: work => work(),
        action: async () => {
          await move();
          if (first) {
            first = false;
            throw new BrowserControlError('navigation failed');
          }
        },
      },
    });
    move = () => fakes[0]!.fake.goto('chrome-error://chromewebdata/');
    const dispatch = dispatcher(session);
    await expect(dispatch.submit('browser.navigate', { url: 'https://fixture.test:9999/' })).rejects.toThrow(
      'navigation failed',
    );
    move = () => fakes[0]!.fake.goto(testUrl);
    await dispatch.submit('browser.navigate', { url: testUrl });
    expect(session.currentUrl).toBe(testUrl);
  });

  it('finds the console error document among other tabs for navigation recovery', async () => {
    let recover!: () => Promise<unknown>;
    const action = vi.fn(async () => {
      await recover();
    });
    const { session, fakes } = setup({
      urls: [testUrl, 'chrome-error://chromewebdata/'],
      control: { consoleUrl: 'https://fixture.test:9999/', run: work => work(), action },
    });
    recover = () => fakes[1]!.fake.goto(testUrl);
    await dispatcher(session).submit('browser.navigate', { url: testUrl });
    expect(action).toHaveBeenCalledWith('chrome-error://chromewebdata/', { kind: 'navigate', url: testUrl });
    expect(fakes[0]!.fake.evaluate).not.toHaveBeenCalled();
  });

  // 2026-12-02: only Chromium's New Tab page was open, and navigate told the model there was no tab.
  it('opens a tab for navigate when no tab the tools may use is open', async () => {
    const { session, fakes, newPage } = setup({ urls: ['chrome://new-tab-page-third-party/'] });
    await dispatcher(session).submit('browser.navigate', { url: testUrl });
    expect(newPage).toHaveBeenCalledOnce();
    expect(fakes[1]!.fake.url()).toBe(testUrl);
    expect(fakes[0]!.fake.url()).toBe('chrome://new-tab-page-third-party/');
  });

  it('opens no tab for other tools when none is open', async () => {
    const { session, newPage } = setup({ urls: ['chrome://new-tab-page-third-party/'] });
    await expect(dispatcher(session).submit('browser.read_page', { url: testUrl })).rejects.toThrow(
      'No existing browser tab',
    );
    expect(newPage).not.toHaveBeenCalled();
  });

  it.each(['browser.read_page', 'browser.click', 'browser.snapshot'])(
    'never reads or clicks an error page with %s',
    async name => {
      const errorUrl = 'chrome-error://chromewebdata/';
      const { session, fakes } = setup({ urls: [errorUrl] });
      await expect(dispatcher(session).submit(name, { url: testUrl })).rejects.toThrow('No existing browser tab');
      expect(fakes[0]!.fake.evaluate).not.toHaveBeenCalled();
      expect(fakes[0]!.fake.mouse.click).not.toHaveBeenCalled();
    },
  );
});

// Tiny DOM fixture exercises the real fixed helper without a browser or Docker.
function domNode(tag: string, attributes: Record<string, string> = {}, text = '') {
  const node = {
    tagName: tag.toUpperCase(),
    type: attributes.type ?? 'text',
    innerText: text,
    textContent: text,
    parentElement: undefined as unknown,
    children: [] as unknown[],
    labels: [] as { textContent: string }[],
    getAttribute: (name: string) => attributes[name] ?? null,
    hasAttribute: (name: string) => name in attributes,
    closest: () => (attributes.hidden ? node : null),
    contains: (other: unknown) => other === node,
    isConnected: true,
    getBoundingClientRect: () => ({ x: 10, y: 10, width: attributes.zero ? 0 : 20, height: 20 }),
    value: '',
  };
  return node;
}
afterEach(() => vi.unstubAllGlobals());
function installDom(nodes: ReturnType<typeof domNode>[]) {
  const html = domNode('html');
  html.children = nodes;
  for (const node of nodes) node.parentElement = html;
  vi.stubGlobal('document', {
    documentElement: html,
    querySelectorAll: () => nodes,
    getElementById: () => null,
    elementFromPoint: () => nodes[0],
  });
  vi.stubGlobal('getComputedStyle', () => ({ display: 'block', visibility: 'visible' }));
  vi.stubGlobal('innerWidth', 1280);
  vi.stubGlobal('innerHeight', 711);
}
describe('fixed read-only element helper', () => {
  it('never inspects password contents or emits input values, and derives names and roles', () => {
    const button = domNode('button', {}, '  Continue  ');
    const input = domNode('input', { type: 'email' });
    input.labels = [{ textContent: 'Email address' }];
    input.value = 'private@example.test';
    const password = domNode('input', { type: 'password', 'aria-label': 'PASSWORD CONTENT' });
    Object.defineProperty(password, 'value', {
      get: () => {
        throw Error('password was read');
      },
    });
    password.getAttribute = () => {
      throw Error('password name was read');
    };
    const hidden = domNode('input', { type: 'hidden' });
    const invisible = domNode('button', { zero: 'true' });
    const tab = domNode('div', { role: 'tab', 'aria-label': 'Settings' });
    const textarea = domNode('textarea', { 'aria-label': 'Message' });
    textarea.value = 'private message';
    const checkbox = domNode('input', { type: 'checkbox', 'aria-label': 'Remember' });
    const select = domNode('select', { 'aria-label': 'Country' });
    installDom([button, input, password, hidden, invisible, tab, textarea, checkbox, select]);
    const result = pageElementsHelper();
    expect(result.elements.map(({ role, name, type, empty }) => ({ role, name, type, empty }))).toEqual([
      { role: 'button', name: 'Continue', type: undefined, empty: undefined },
      { role: 'textbox', name: 'Email address', type: 'email', empty: false },
      { role: 'tab', name: 'Settings', type: undefined, empty: undefined },
      { role: 'textbox', name: 'Message', type: undefined, empty: false },
      { role: 'checkbox', name: 'Remember', type: 'checkbox', empty: true },
      { role: 'combobox', name: 'Country', type: undefined, empty: undefined },
    ]);
    expect(JSON.stringify(result)).not.toMatch(/private|PASSWORD/);
    expect(pageElementsHelper(input as unknown as Element).elements[0]?.name).toBe('Email address');
  });

  it('caps names, candidate count and serialized data before CDP transfer', () => {
    installDom(Array.from({ length: 400 }, () => domNode('button', {}, 'x'.repeat(2000))));
    const result = pageElementsHelper();
    expect(result.truncated).toBe(true);
    expect(result.elements.length).toBeLessThanOrEqual(300);
    expect(result.elements.every(element => element.name.length === 120)).toBe(true);
    expect(JSON.stringify(result).length).toBeLessThan(24_100);
  });
});

// A small tree whose contains() follows parentElement, with per-node computed styles.
type TreeNode = ReturnType<typeof domNode> & { style: Record<string, string> };
function tree(
  tag: string,
  children: TreeNode[] = [],
  attributes: Record<string, string> = {},
  style: Record<string, string> = {},
): TreeNode {
  const node = Object.assign(domNode(tag, attributes), { style, children }) as TreeNode;
  node.contains = (other: unknown) => {
    for (let at = other as TreeNode | undefined; at; at = at.parentElement as TreeNode | undefined)
      if (at === node) return true;
    return false;
  };
  for (const child of children) child.parentElement = node;
  return node;
}
function installTree(candidate: TreeNode, hit: TreeNode, ...top: TreeNode[]) {
  const body = tree('body', top);
  const html = tree('html', [body]);
  vi.stubGlobal('document', {
    documentElement: html,
    body,
    querySelectorAll: () => [candidate],
    getElementById: () => null,
    elementFromPoint: () => hit,
  });
  vi.stubGlobal('getComputedStyle', (node: TreeNode) => ({
    display: 'block',
    visibility: 'visible',
    position: 'static',
    pointerEvents: 'auto',
    ...node.style,
  }));
  vi.stubGlobal('innerWidth', 1280);
  vi.stubGlobal('innerHeight', 711);
}
describe('pass-through elements (pointer-events: none)', () => {
  // Google Flights result row: <div jsaction><div role=link style=pointer-events:none/><div>…content…</div></div>
  const row = (
    options: {
      linkStyle?: Record<string, string>;
      layer?: Record<string, string>;
      layerAttributes?: Record<string, string>;
    } = {},
  ) => {
    const content = tree('span');
    const layer = tree('div', [tree('div', [content])], options.layerAttributes, options.layer);
    const link = tree('div', [], { role: 'link', 'aria-label': 'Row' }, options.linkStyle ?? { pointerEvents: 'none' });
    return { link, root: tree('div', [link, layer], { jsaction: 'click' }), content };
  };
  it('reaches the row through the content laid out under it in the same container', () => {
    const { link, root, content } = row();
    installTree(link, content, root);
    expect(pageElementsHelper().elements[0]).toMatchObject({ role: 'link', hit: true });
  });
  it.each([
    ['a fixed layer', { layer: { position: 'fixed' } }],
    ['a sticky header', { layer: { position: 'sticky' } }],
    ['a dialog', { layerAttributes: { role: 'dialog' } }],
    ['an aria-modal layer', { layerAttributes: { 'aria-modal': 'true' } }],
    ['a <dialog>', {}, 'dialog'],
  ] as const)('never clicks through %s between them', (_name, options, tag?: string) => {
    const content = tree('span');
    const layer = tree(
      tag ?? 'div',
      [content],
      'layerAttributes' in options ? options.layerAttributes : {},
      'layer' in options ? options.layer : {},
    );
    const link = tree('div', [], { role: 'link', 'aria-label': 'Row' }, { pointerEvents: 'none' });
    installTree(link, content, tree('div', [link, layer]));
    expect(pageElementsHelper().elements[0]?.hit).toBe(false);
  });
  it('refuses a covering node from another part of the page and a covered element that takes pointer events', () => {
    const { link, root } = row();
    const backdrop = tree('div');
    installTree(link, backdrop, root, backdrop);
    expect(pageElementsHelper().elements[0]?.hit).toBe(false);
    const solid = row({ linkStyle: {} });
    installTree(solid.link, solid.content, solid.root);
    expect(pageElementsHelper().elements[0]?.hit).toBe(false);
  });
  it('refuses when the shared container is body', () => {
    const content = tree('span');
    const link = tree('div', [], { role: 'link', 'aria-label': 'Row' }, { pointerEvents: 'none' });
    installTree(link, content, link, tree('div', [content]));
    expect(pageElementsHelper().elements[0]?.hit).toBe(false);
  });
});
