import type { Dialog } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';
import { type BrowserControl, LeaseBrowserControl } from '../../../src/browser/control.ts';
import { SignInPageError } from '../../../src/browser/detection.ts';
import { normalizeKey } from '../../../src/browser/keys.ts';
import { pageEvidenceHelper } from '../../../src/browser/page-helpers.ts';
import { browserToolDescriptors } from '../../../src/browser/tool-schemas.ts';
import { BrowserSession } from '../../../src/browser/tools.ts';
import { NeedsUser } from '../../../src/contracts.ts';
import { dispatcher, fakePage, setup, testUrl } from './fake.ts';

describe('any-site browser tools', () => {
  it.each(['http://news.example/article?q=read', 'https://another.example/path?item=42'])(
    'reads every output on %s without redaction',
    async destination => {
      const { session, fakes } = setup({ urls: ['about:blank'] });
      const dispatch = dispatcher(session);
      fakes[0]!.fake.evidence.title = 'Arbitrary website';
      fakes[0]!.fake.evidence.text = 'Full page text';
      const navigation = await dispatch.submit('browser.navigate', { url: destination });
      expect(navigation.values[0]).toEqual({ url: destination, title: 'Arbitrary website' });
      const read = await dispatch.submit('browser.read_page', { url: destination });
      expect(read.values[0]).toEqual({
        url: destination,
        title: 'Arbitrary website',
        text: 'Full page text',
        truncated: false,
      });
      const snapshot = await dispatch.submit('browser.snapshot', { url: destination });
      expect(snapshot.values[0]).toMatchObject({ url: destination, title: 'Arbitrary website', elements: [] });
      const screenshot = await dispatch.submit('browser.screenshot', { url: destination });
      expect(screenshot.values[0]).toMatchObject({ url: destination, type: 'image', base64: 'cG5n' });
      fakes[0]!.fake.mouse.click.mockImplementationOnce(async () => {
        await fakes[0]!.fake.goto('https://third.example/destination');
      });
      const click = await dispatch.submit('browser.click', { url: destination });
      expect(click.values[0]).toEqual({
        url: 'https://third.example/destination',
        title: 'Arbitrary website',
        navigated: true,
      });
    },
  );

  it('lists and switches between arbitrary hosts, excluding unsafe or credential-bearing tabs', async () => {
    const urls = ['https://news.example/article', 'http://other.example/path'];
    const { session, fakes } = setup({
      urls: [
        ...urls,
        'about:blank',
        'file:///private',
        'chrome://settings',
        'javascript:alert(1)',
        'data:text/html,private',
        'https://user:password@private.example/',
      ],
    });
    const dispatch = dispatcher(session);
    const list = await dispatch.submit('browser.tab_list', {});
    expect(list.values[0]).toEqual({
      tabs: urls.map((url, i) => ({ tabId: `tab-${i + 1}`, url, title: 'Fixture' })),
      hiddenTabs: 1,
    });
    for (const { fake } of fakes.slice(2)) expect(fake.title).not.toHaveBeenCalled();
    await dispatch.submit('browser.tab_switch', { tabId: 'tab-2', url: urls[1]! });
    expect(fakes[1]!.fake.bringToFront).toHaveBeenCalledOnce();
    expect(session.currentUrl).toBe(urls[1]);
    expect((await dispatch.submit('browser.tab_list', {})).values[0]).toEqual(list.values[0]);
  });

  it('refuses to act on a sign-in page on arbitrary hosts without latching', async () => {
    const { session, fakes } = setup({ urls: ['https://arbitrary.example/page'] });
    const fake = fakes[0]!.fake;
    fake.evidence.password = true;
    const refused = dispatcher(session).submit('browser.type', { url: fake.url(), text: 'stop' });
    await expect(refused).rejects.toBeInstanceOf(SignInPageError);
    await expect(refused).rejects.toThrow(/arbitrary\.example shows a sign-in page.*call browser_login/);
    // The host's browser_login is the way in; the
    // model never types into the form itself.
    await expect(refused).rejects.toThrow(/Never type a password yourself/);
    expect(session.needsUser).toBeUndefined();
    expect(fake.keyboard.insertText).not.toHaveBeenCalled();
  });

  it.each(['captcha', 'blocked'])('preserves NeedsUser for %s on arbitrary hosts', async reason => {
    const { session, fakes } = setup({ urls: ['https://arbitrary.example/page'] });
    const fake = fakes[0]!.fake;
    if (reason === 'captcha') fake.evidence.challenge = true;
    if (reason === 'blocked') fake.evidence.text = 'Access denied';
    await expect(dispatcher(session).submit('browser.type', { url: fake.url(), text: 'stop' })).rejects.toMatchObject({
      reason,
    });
    expect(session.needsUser).toBeInstanceOf(NeedsUser);
    expect(fake.keyboard.insertText).not.toHaveBeenCalled();
  });
});

describe('browser tools', () => {
  it.each(['https://fixture.test/?q=SFO LAX', 'https://fixture.test/?q=*'])(
    'waits for the main-frame event and reports the actual rewritten URL for %s',
    async requested => {
      let navigate: (url: string) => Promise<unknown>;
      const control = {
        run: <T>(work: () => Promise<T>) => work(),
        action: async (_url: string, command: Record<string, unknown>) => {
          await navigate(String(command.url));
        },
      };
      const { session, fakes } = setup({ control });
      const final = 'https://fixture.test/search?tfs=encoded';
      navigate = async () => fakes[0]!.fake.goto(final);
      const result = await dispatcher(session).submit('browser.navigate', { url: requested });
      expect(result.values[0]).toMatchObject({ url: final });
      expect(fakes[0]!.fake.waitForEvent).toHaveBeenCalledWith(
        'framenavigated',
        expect.objectContaining({ timeout: 15_000 }),
      );
      expect(fakes[0]!.fake.waitForLoadState).toHaveBeenCalledWith('domcontentloaded', { timeout: 15_000 });
    },
  );
  it('handles a navigation event rejection after the console has failed', async () => {
    const control = {
      run: <T>(work: () => Promise<T>) => work(),
      action: async () => {
        throw new Error('console failed');
      },
    };
    const { session, fakes } = setup({ control });
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      fakes[0]!.fake.waitForEvent.mockRejectedValueOnce(new Error('navigation timeout'));
      await expect(dispatcher(session).submit('browser.navigate', { url: testUrl })).rejects.toThrow();
      await new Promise(resolve => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
  it('exposes exactly the twelve actions and matching JSON schemas', () => {
    const { session } = setup();
    // browser.login runs for the host only: the model never sees it, so it cannot pass its own text.
    expect(session.tools().map(tool => tool.name)).toEqual([
      ...browserToolDescriptors.map(tool => tool.name),
      'browser.login',
    ]);
    expect(browserToolDescriptors.map(tool => tool.name)).toEqual(
      [
        'screenshot',
        'snapshot',
        'read_page',
        'click',
        'type',
        'scroll',
        'key',
        'navigate',
        'back',
        'wait',
        'tab_list',
        'tab_switch',
      ].map(name => `browser.${name}`),
    );
    expect(JSON.stringify(browserToolDescriptors)).not.toMatch(/cookie|evaluate|download|settings/);
    for (const tool of browserToolDescriptors) {
      if (tool.name !== 'browser.tab_list') expect(tool.inputSchema.required).toContain('url');
    }
    expect(browserToolDescriptors.find(tool => tool.name === 'browser.type')?.inputSchema).toMatchObject({
      properties: { text: { type: 'string', maxLength: 4096 } },
      required: ['url', 'text'],
    });
  });

  it('lists points as fixed-length arrays, never as tuples (Qwen on Alibaba refuses array-form items)', () => {
    const schemas = JSON.stringify(browserToolDescriptors.map(tool => tool.inputSchema));
    expect(schemas).not.toMatch(/"items":\[|additionalItems|prefixItems/);
    expect(browserToolDescriptors.find(tool => tool.name === 'browser.click')?.inputSchema).toMatchObject({
      properties: { coordinate: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 } },
    });
  });

  it('navigates, reads capped page text, clicks and types', async () => {
    const { session, fakes } = setup({ urls: ['about:blank'] });
    const dispatch = dispatcher(session);
    await dispatch.submit('browser.navigate', { url: testUrl });
    const read = await dispatch.submit('browser.read_page', { url: testUrl, maxChars: 7 });
    expect(read.values[0]).toMatchObject({ text: 'Visible', truncated: true });
    await dispatch.submit('browser.click', { url: testUrl, coordinate: [30, 40] });
    await dispatch.submit('browser.type', { url: testUrl, text: 'fixture only' });
    expect(fakes[0]!.fake.mouse.click).toHaveBeenCalledWith(30, 40, { button: 'left', clickCount: 1 });
    expect(fakes[0]!.fake.keyboard.insertText).toHaveBeenCalledExactlyOnceWith('fixture only');
    const screenshot = await dispatch.submit('browser.screenshot', { url: testUrl });
    expect(screenshot.values[0]).toMatchObject({ type: 'image', mediaType: 'image/png', base64: 'cG5n' });
    expect(fakes[0]!.fake.screenshot).toHaveBeenCalledWith(expect.objectContaining({ fullPage: false, scale: 'css' }));
  });

  it('refuses to type when the url argument names another site, and accepts an older URL of the same site', async () => {
    const { session, fakes } = setup();
    await expect(
      dispatcher(session).submit('browser.type', { url: 'https://other.test/form', text: 'x' }),
    ).rejects.toThrow('The tab is now on another site');
    await expect(
      dispatcher(session).submit('browser.type', { url: 'http://fixture.test/form', text: 'x' }),
    ).rejects.toThrow('another site');
    expect(fakes[0]!.fake.keyboard.insertText).not.toHaveBeenCalled();
    fakes[0]!.fake.pushState('/form?step=2');
    await dispatcher(session).submit('browser.type', { url: testUrl, text: 'x' });
    expect(fakes[0]!.fake.keyboard.insertText).toHaveBeenCalledOnce();
  });

  it.each([
    'javascript:alert(1)',
    'file:///etc/passwd',
    'chrome://settings',
    'data:text/html,hello',
    'https://user:password@fixture.test/',
  ])('rejects unsafe navigate target %s', async target => {
    const { session, fakes } = setup();
    await expect(dispatcher(session).submit('browser.navigate', { url: target })).rejects.toThrow();
    expect(fakes[0]!.fake.goto).not.toHaveBeenCalled();
  });

  it('rejects extra capabilities and bounded argument violations', async () => {
    const { session, fakes } = setup();
    const dispatch = dispatcher(session);
    for (const [tool, args] of [
      ['browser.read_page', { url: testUrl, expression: 'document.cookie' }],
      ['browser.wait', { url: testUrl, duration: 100 }],
      ['browser.type', { url: testUrl, text: 'x'.repeat(4097) }],
      ['browser.click', { url: testUrl, coordinate: [9999, 9999] }],
      ['browser.screenshot', { url: testUrl, region: [5, 5, 1, 1] }],
    ] as const)
      await expect(dispatch.submit(tool, args)).rejects.toThrow();
    expect(fakes[0]!.fake.mouse.click).not.toHaveBeenCalled();
    expect(fakes[0]!.fake.screenshot).not.toHaveBeenCalled();
  });

  it('lists stable existing tab IDs and URLs and switches only to a matching URL', async () => {
    const second = 'https://fixture.test/second';
    const { session, fakes } = setup({ urls: [testUrl, second, 'chrome://settings'] });
    const dispatch = dispatcher(session);
    const list = await dispatch.submit('browser.tab_list', {});
    expect(list.values[0]).toEqual({
      tabs: [
        { tabId: 'tab-1', url: testUrl, title: 'Fixture' },
        { tabId: 'tab-2', url: second, title: 'Fixture' },
      ],
      hiddenTabs: 0,
    });
    await expect(
      dispatch.submit('browser.tab_switch', { tabId: 'tab-2', url: 'https://www.google.com/' }),
    ).rejects.toThrow();
    await dispatch.submit('browser.tab_switch', { tabId: 'tab-2', url: second });
    expect(fakes[1]!.fake.bringToFront).toHaveBeenCalledOnce();
    expect(session.currentUrl).toBe(second);
    await session.close();
    await session.close();
  });

  it('latches NeedsUser and does not act/retry until trusted handback', async () => {
    const { session, fakes } = setup();
    fakes[0]!.fake.evidence.text = 'Our systems have detected unusual traffic from your computer network.';
    const dispatch = dispatcher(session);
    await expect(dispatch.submit('browser.type', { url: testUrl, text: 'stop' })).rejects.toMatchObject({
      reason: 'blocked',
    });
    expect(session.needsUser).toBeInstanceOf(NeedsUser);
    expect(fakes[0]!.fake.keyboard.insertText).not.toHaveBeenCalled();
    fakes[0]!.fake.evidence.text = 'Resolved by the fixture user';
    await expect(dispatch.submit('browser.navigate', { url: testUrl })).rejects.toMatchObject({ reason: 'blocked' });
    expect(fakes[0]!.fake.goto).not.toHaveBeenCalled();
    session.resumeAfterUser();
    await dispatch.submit('browser.read_page', { url: testUrl });
  });

  it('reports main document HTTP errors without a takeover and cancels downloads', async () => {
    const { session, fakes } = setup();
    const dispatch = dispatcher(session);
    await dispatch.submit('browser.read_page', { url: testUrl });
    const fake = fakes[0]!.fake;
    fake.handlers.get('response')![0]!({
      request: () => ({ isNavigationRequest: () => true }),
      frame: () => fake,
      url: () => testUrl,
      status: () => 429,
    });
    await expect(dispatch.submit('browser.read_page', { url: testUrl })).rejects.toThrow(
      'HTTP 429 from fixture.test: the site is rate limiting',
    );
    expect(session.needsUser).toBeUndefined();
    const cancel = vi.fn(async () => {});
    fake.handlers.get('download')![0]!({ cancel });
    expect(cancel).toHaveBeenCalledOnce();
  });
});

describe('takeover and fixed helpers', () => {
  it('fails closed without a lease and while the human holds or the lease expires', async () => {
    const work = vi.fn(async () => true);
    await expect(new LeaseBrowserControl().run(work)).rejects.toBeInstanceOf(NeedsUser);
    const lease = {
      controller: 'user' as 'user' | 'agent',
      expiresAt: Date.now() + 5000,
      run: async <T>(action: () => Promise<T>) => action(),
    };
    const control = new LeaseBrowserControl(lease);
    await expect(control.run(work)).rejects.toBeInstanceOf(NeedsUser);
    lease.controller = 'agent';
    lease.expiresAt = NaN;
    await expect(control.run(work)).rejects.toBeInstanceOf(NeedsUser);
    lease.expiresAt = Date.now() - 1;
    await expect(control.run(work)).rejects.toBeInstanceOf(NeedsUser);
    expect(work).not.toHaveBeenCalled();
    lease.expiresAt = Date.now() + 5000;
    expect(await control.run(work)).toBe(true);
  });

  it("leaves a page's dialog for the user between the agent's actions, and answers it as Playwright does in one", async () => {
    const { page } = fakePage();
    let opened: ((dialog: Dialog) => void) | undefined;
    const answers: string[] = [];
    const dialog = (type: string) =>
      ({
        type: () => type,
        accept: async () => void answers.push(`accept ${type}`),
        dismiss: async () => void answers.push(`dismiss ${type}`),
      }) as unknown as Dialog;
    let during: Dialog | undefined;
    const control: BrowserControl = {
      run: async action => {
        if (during) opened?.(during);
        return action();
      },
    };
    const session = new BrowserSession(
      { pages: () => [page], close: async () => {}, onDialog: listener => (opened = listener) },
      control,
    );
    const dispatch = dispatcher(session);
    opened?.(dialog('confirm'));
    opened?.(dialog('beforeunload'));
    expect(answers).toEqual([]);
    // The agent acts again: what the user left open is answered first.
    await dispatch.submit('browser.screenshot', { url: testUrl });
    expect(answers).toEqual(['dismiss confirm', 'accept beforeunload']);
    // Opened while the agent acts: answered at once.
    during = dialog('alert');
    await dispatch.submit('browser.screenshot', { url: testUrl });
    expect(answers.at(-1)).toBe('dismiss alert');
  });

  it('default BrowserSession never reaches the page without console control wiring', async () => {
    const { page, fake } = fakePage();
    const session = new BrowserSession({ pages: () => [page], close: async () => {} });
    const tool = session.tools()[0]!;
    await expect(tool.execute({ url: testUrl })).rejects.toBeInstanceOf(NeedsUser);
    expect(fake.evaluate).not.toHaveBeenCalled();
    expect(session.needsUser).toBeInstanceOf(NeedsUser);
  });

  it('allows page editing/navigation keys but blocks browser chrome and clipboard shortcuts', () => {
    expect(normalizeKey('ctrl+a')).toBe('Control+a');
    expect(normalizeKey('Shift+Tab')).toBe('Shift+Tab');
    expect(normalizeKey('Return')).toBe('Enter');
    for (const key of [
      'Control+l',
      'Control+v',
      'Control+c',
      'Control+Shift+a',
      'F12',
      'Alt+Left',
      'Meta+o',
      'Control+Shift+j',
      'PrintScreen',
    ])
      expect(() => normalizeKey(key)).toThrow();
  });

  it('fixed evaluation helper caps transfer and never reads form values/storage/cookies', () => {
    const querySelector = vi.fn(() => null);
    const querySelectorAll = vi.fn(() => []);
    vi.stubGlobal('document', {
      body: { innerText: 'a'.repeat(100_000) },
      title: 'b'.repeat(2000),
      querySelector,
      querySelectorAll,
    });
    try {
      const result = pageEvidenceHelper();
      expect(result.text).toHaveLength(65_536);
      expect(result.title).toHaveLength(1024);
      expect(Object.keys(result)).toEqual(['title', 'text', 'password', 'challenge', 'candidates']);
      expect(result.candidates).toEqual([]);
      expect(querySelector).not.toHaveBeenCalled();
      expect(querySelectorAll).toHaveBeenCalledWith('input[type="password"]');
      expect(querySelectorAll).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // What the helper reads to record an element (tag, id, classes, flags, parent) on a mocked one.
  const bare = (tagName: string) => ({
    tagName,
    id: '',
    classList: [] as string[],
    hasAttribute: () => false,
    getAttribute: (_name: string): string | null => null,
    parentElement: null,
  });
  it('counts only a password field the user can see as a sign-in page', () => {
    // Some sites keep their closed sign-in dialog's form in the document after signing in.
    const field = (rect: { width: number; height: number }, style = {}, hiddenAncestor = false) => ({
      ...bare('INPUT'),
      getBoundingClientRect: () => ({ ...rect, bottom: 100, right: 100 }),
      style: { visibility: 'visible', display: 'block', ...style },
      closest: () => (hiddenAncestor ? {} : null),
    });
    const check = (fields: ReturnType<typeof field>[]) => {
      vi.stubGlobal('document', {
        body: { innerText: '' },
        title: '',
        querySelector: () => null,
        querySelectorAll: () => fields,
      });
      vi.stubGlobal('getComputedStyle', (el: { style: unknown }) => el.style);
      try {
        return pageEvidenceHelper().password;
      } finally {
        vi.unstubAllGlobals();
      }
    };
    expect(check([field({ width: 0, height: 0 })])).toBe(false);
    expect(check([field({ width: 200, height: 30 }, { display: 'none' })])).toBe(false);
    expect(check([field({ width: 200, height: 30 }, { visibility: 'hidden' })])).toBe(false);
    expect(check([field({ width: 200, height: 30 }, {}, true)])).toBe(false);
    expect(check([field({ width: 0, height: 0 }), field({ width: 200, height: 30 })])).toBe(true);
  });

  it('counts only a challenge the user can see, never an invisible reCAPTCHA badge', () => {
    // Some sites loads reCAPTCHA Enterprise on every page as a hidden size=invisible badge frame.
    type Options = { src?: string; size?: string; inside?: string; checkVisibility?: boolean };
    const element = (rect: { width: number; height: number; top?: number }, style = {}, options: Options = {}) => ({
      ...bare(options.src ? 'IFRAME' : 'DIV'),
      src: options.src ?? '',
      getBoundingClientRect: () => ({ ...rect, bottom: (rect.top ?? 0) + rect.height, right: rect.width }),
      style: { visibility: 'visible', display: 'block', opacity: '1', ...style },
      getAttribute: (name: string) => (name === 'data-size' ? (options.size ?? null) : null),
      closest: (selector: string) => (options.inside && selector.includes(options.inside) ? {} : null),
      ...(options.checkVisibility === undefined ? {} : { checkVisibility: () => options.checkVisibility }),
    });
    const check = (elements: ReturnType<typeof element>[]) => {
      vi.stubGlobal('document', {
        body: { innerText: '' },
        title: '',
        querySelector: () => null,
        querySelectorAll: (selector: string) => (selector.includes('password') ? [] : elements),
      });
      vi.stubGlobal('getComputedStyle', (el: { style: unknown }) => el.style);
      try {
        return pageEvidenceHelper().challenge;
      } finally {
        vi.unstubAllGlobals();
      }
    };
    const anchor = 'https://www.google.com/recaptcha/enterprise/anchor?ar=1&k=key&co=x&hl=en&v=1';
    const box = { width: 304, height: 78 };
    // The DoorDash badge as measured in the live page: 256×60, visibility hidden, inside .grecaptcha-badge.
    expect(
      check([
        element(
          { width: 256, height: 60 },
          { visibility: 'hidden' },
          { src: `${anchor}&size=invisible`, inside: '.grecaptcha-badge' },
        ),
      ]),
    ).toBe(false);
    // Each signal alone is enough to rule it out.
    expect(check([element(box, {}, { src: `${anchor}&size=invisible` })])).toBe(false);
    expect(check([element(box, {}, { src: anchor, inside: '.grecaptcha-badge' })])).toBe(false);
    expect(check([element(box, { visibility: 'hidden' }, { src: anchor })])).toBe(false);
    expect(check([element(box, { display: 'none' }, { src: anchor })])).toBe(false);
    expect(check([element(box, { opacity: '0' }, { src: anchor })])).toBe(false);
    expect(check([element(box, {}, { src: anchor, checkVisibility: false })])).toBe(false);
    expect(check([element(box, {}, { size: 'invisible' })])).toBe(false);
    expect(check([element({ width: 0, height: 0 }, {}, { src: anchor })])).toBe(false);
    // The hidden challenge frame waits far above the page until it asks.
    expect(
      check([element({ width: 400, height: 580, top: -10_000 }, {}, { src: anchor.replace('anchor', 'bframe') })]),
    ).toBe(false);
    // A checkbox or picture challenge on screen is one.
    expect(check([element(box, {}, { src: anchor, checkVisibility: true })])).toBe(true);
    expect(
      check([element({ width: 400, height: 580, top: 100 }, {}, { src: anchor.replace('anchor', 'bframe') })]),
    ).toBe(true);
    expect(check([element(box)])).toBe(true);
  });
});
