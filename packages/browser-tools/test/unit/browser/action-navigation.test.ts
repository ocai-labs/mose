import { describe, expect, it, vi } from 'vitest';
import { BrowserControlError } from '../../../src/browser/control.ts';
import { SignInPageError } from '../../../src/browser/detection.ts';
import { pageElementsHelper } from '../../../src/browser/elements.ts';
import { pageEvidenceHelper } from '../../../src/browser/page-helpers.ts';
import { NeedsUser } from '../../../src/contracts.ts';
import { dispatcher, setup, testUrl } from './fake.ts';

describe('input action navigation', () => {
  it('reports a completed element click when evidence races the next document', async () => {
    const { session, fakes } = setup();
    const fake = fakes[0]!.fake;
    fake.elements.push({
      path: [1, 0],
      role: 'link',
      name: 'Article',
      rect: { x: 20, y: 30, width: 80, height: 40 },
      viewport: { width: 1280, height: 711 },
      hit: true,
    });
    const dispatch = dispatcher(session);
    await dispatch.submit('browser.snapshot', { url: testUrl });
    const destination = 'https://fixture.test/article/2';
    fake.mouse.click.mockImplementationOnce(async () => {
      fake.evaluate.mockImplementationOnce(async () => {
        await fake.goto(destination);
        fake.evidence.title = 'Article 2';
        throw new Error('page.evaluate: Execution context was destroyed, most likely because of a navigation');
      });
    });

    const result = await dispatch.submit('browser.click', { url: testUrl, element: 'e1' });

    expect(result.values[0]).toEqual({ url: destination, title: 'Article 2', navigated: true });
    expect(fake.waitForLoadState).toHaveBeenCalledWith('domcontentloaded', { timeout: 5_000 });
    expect(fake.mouse.click).toHaveBeenCalledOnce();
    await expect(dispatch.submit('browser.click', { url: destination, element: 'e1' })).rejects.toThrow(
      'stale element',
    );
    expect(fake.mouse.click).toHaveBeenCalledOnce();
  });

  describe.each([false, true])('with console input = %s', consoleInput => {
    it.each(['click', 'element click', 'key', 'type', 'element type', 'scroll'])(
      'recovers evidence after %s without repeating input',
      async action => {
        let sent!: () => Promise<void>;
        const control = {
          run: <T>(work: () => Promise<T>) => work(),
          action: vi.fn(async (_url: string, command: Record<string, unknown>) => {
            if (
              (command.type === 'mouseReleased' && action.includes('click')) ||
              command.kind === 'text' ||
              command.type === 'keyDown' ||
              command.kind === 'wheel'
            )
              await sent();
          }),
        };
        const { session, fakes } = setup(consoleInput ? { control } : {});
        const fake = fakes[0]!.fake;
        fake.elements.push({
          path: [1, 0],
          role: 'link',
          name: 'Article',
          rect: { x: 20, y: 30, width: 80, height: 40 },
          viewport: { width: 1280, height: 711 },
          hit: true,
        });
        const dispatch = dispatcher(session);
        await dispatch.submit('browser.snapshot', { url: testUrl });
        sent = vi.fn(async () => {
          fake.evaluate.mockImplementationOnce(async () => {
            await fake.goto('https://fixture.test/article/2');
            fake.evidence.title = 'New document';
            throw new Error('Execution context was destroyed');
          });
        });
        if (!consoleInput) {
          fake.mouse.click.mockImplementation(sent);
          fake.keyboard.press.mockImplementation(sent);
          fake.keyboard.insertText.mockImplementation(sent);
          fake.mouse.wheel.mockImplementation(sent);
        }
        const name = action.replace('element ', '');
        const args = {
          url: testUrl,
          ...(action.startsWith('element') ? { element: 'e1' } : {}),
          ...(action === 'click' ? { coordinate: [40, 50] } : {}),
          ...(name === 'key' ? { text: 'Enter' } : name === 'type' ? { text: 'submitted' } : {}),
          ...(name === 'scroll' ? { deltaX: 0, deltaY: 100 } : {}),
        };

        const result = await dispatch.submit(`browser.${name}`, args);

        expect(result.values[0]).toEqual({
          url: 'https://fixture.test/article/2',
          title: 'New document',
          navigated: true,
        });
        expect(sent).toHaveBeenCalledOnce();
        expect(fake.waitForLoadState).toHaveBeenCalledOnce();
        expect(
          fake.evaluate.mock.calls.every(([helper]) => helper === pageEvidenceHelper || helper === pageElementsHelper),
        ).toBe(true);
        if (consoleInput) {
          for (const input of [...Object.values(fake.mouse), ...Object.values(fake.keyboard)])
            expect(input).not.toHaveBeenCalled();
          expect(control.action).toHaveBeenCalled();
        }
      },
    );
  });

  it.each([
    'Execution context was destroyed',
    'Target closed',
    'Target page, context or browser has been closed',
    'Frame was detached',
  ])('waits for the URL to change after %s', async message => {
    const { session, fakes } = setup();
    const fake = fakes[0]!.fake;
    fake.mouse.click.mockImplementationOnce(async () => {
      fake.evaluate.mockRejectedValueOnce(new Error(message));
    });
    fake.waitForLoadState.mockImplementationOnce(async () => {
      await fake.goto('https://fixture.test/next');
      fake.evidence.title = 'Next';
    });
    const result = await dispatcher(session).submit('browser.click', { url: testUrl });
    expect(result.values[0]).toEqual({ url: 'https://fixture.test/next', title: 'Next', navigated: true });
    expect(fake.mouse.click).toHaveBeenCalledOnce();
  });

  it('retries evidence even when the bounded load-state wait times out', async () => {
    const { session, fakes } = setup();
    const fake = fakes[0]!.fake;
    fake.mouse.click.mockImplementationOnce(async () => {
      await fake.goto('https://fixture.test/next');
      fake.evaluate.mockRejectedValueOnce(new Error('Execution context was destroyed'));
    });
    fake.waitForLoadState.mockRejectedValueOnce(new Error('Timeout 5000ms exceeded'));
    const result = await dispatcher(session).submit('browser.click', { url: testUrl });
    expect(result.values[0]).toEqual({ url: 'https://fixture.test/next', title: 'Fixture', navigated: true });
    expect(fake.mouse.click).toHaveBeenCalledOnce();
  });

  it('acknowledges an unreadable destination', async () => {
    const { session, fakes } = setup();
    const fake = fakes[0]!.fake;
    const destination = 'https://fixture.test/next';
    fake.mouse.click.mockImplementationOnce(async () => {
      await fake.goto(destination);
      fake.evaluate.mockRejectedValue(new Error('Target closed'));
    });
    fake.waitForLoadState.mockRejectedValueOnce(new Error('Timeout 5000ms exceeded'));
    const result = await dispatcher(session).submit('browser.click', { url: testUrl });
    expect(result.values[0]).toEqual({ url: destination, navigated: true, navigating: true });
    expect(fake.evaluate).toHaveBeenCalledTimes(3);
    expect(fake.waitForLoadState).toHaveBeenCalledExactlyOnceWith('domcontentloaded', { timeout: 5_000 });
    expect(fake.mouse.click).toHaveBeenCalledOnce();
  });

  it('expires snapshot ids when the next document is still pending at the same URL', async () => {
    const { session, fakes } = setup();
    const fake = fakes[0]!.fake;
    fake.elements.push({
      path: [1, 0],
      role: 'link',
      name: 'Article',
      rect: { x: 20, y: 30, width: 80, height: 40 },
      viewport: { width: 1280, height: 711 },
      hit: true,
    });
    const dispatch = dispatcher(session);
    await dispatch.submit('browser.snapshot', { url: testUrl });
    const evaluate = fake.evaluate.getMockImplementation()!;
    fake.mouse.click.mockImplementationOnce(async () => {
      fake.evaluate.mockRejectedValue(new Error('Execution context was destroyed'));
    });
    const result = await dispatch.submit('browser.click', { url: testUrl, element: 'e1' });
    expect(result.values[0]).toEqual({ url: testUrl, navigated: true, navigating: true });
    fake.evaluate.mockImplementation(evaluate);
    await expect(dispatch.submit('browser.click', { url: testUrl, element: 'e1' })).rejects.toThrow('stale element');
    expect(fake.mouse.click).toHaveBeenCalledOnce();
  });

  it('preserves a known captcha signal even if the next document stays unreadable', async () => {
    const { session, fakes } = setup();
    const fake = fakes[0]!.fake;
    fake.mouse.click.mockImplementationOnce(async () => {
      await fake.goto('https://fixture.test/captcha');
      fake.evaluate.mockRejectedValue(new Error('Execution context was destroyed'));
    });
    await expect(dispatcher(session).submit('browser.click', { url: testUrl })).rejects.toMatchObject({
      reason: 'captcha',
    });
    expect(session.needsUser).toBeInstanceOf(NeedsUser);
    expect(fake.mouse.click).toHaveBeenCalledOnce();
  });

  it('reports a sign-in page reached by input without latching, even if it stays unreadable', async () => {
    const { session, fakes } = setup();
    const fake = fakes[0]!.fake;
    fake.mouse.click.mockImplementationOnce(async () => {
      await fake.goto('https://fixture.test/login');
      fake.evaluate.mockRejectedValue(new Error('Execution context was destroyed'));
    });
    // The click happened: its result says where it led and what to do there, without a takeover.
    const { values } = await dispatcher(session).submit('browser.click', { url: testUrl });
    expect(values[0]).toMatchObject({ signInPage: true, hint: expect.stringContaining('call browser_login') });
    expect(session.needsUser).toBeUndefined();
    expect(fake.mouse.click).toHaveBeenCalledOnce();
  });

  it('reports a bare HTTP error after input as an ordinary failure without latching', async () => {
    const { session, fakes } = setup();
    const fake = fakes[0]!.fake;
    fake.mouse.click.mockImplementationOnce(async () => {
      await fake.goto('https://fixture.test/next');
      fake.handlers.get('response')![0]!({
        request: () => ({ isNavigationRequest: () => true }),
        frame: () => fake,
        url: fake.url,
        status: () => 403,
      });
      fake.evaluate.mockRejectedValue(new Error('Execution context was destroyed'));
    });
    const dispatch = dispatcher(session);
    await expect(dispatch.submit('browser.click', { url: testUrl })).rejects.toThrow(
      'HTTP 403 from fixture.test: the site refused this automated browser',
    );
    expect(session.needsUser).toBeUndefined();
    fake.evaluate.mockResolvedValue(fake.evidence);
    await expect(dispatch.submit('browser.key', { url: fake.url(), text: 'Enter' })).rejects.toThrow('HTTP 403');
    expect(fake.keyboard.press).not.toHaveBeenCalled();
    expect((await dispatch.submit('browser.navigate', { url: testUrl })).values[0]).toEqual({
      url: testUrl,
      title: 'Fixture',
    });
  });

  it('discards evidence from an old document even if evaluation resolves during navigation', async () => {
    const { session, fakes } = setup();
    const fake = fakes[0]!.fake;
    fake.mouse.click.mockImplementationOnce(async () => {
      fake.evaluate.mockImplementationOnce(async () => {
        const oldEvidence = { ...fake.evidence, title: 'Old document' };
        await fake.goto('https://fixture.test/next');
        fake.evidence.title = 'New document';
        return oldEvidence;
      });
    });
    const result = await dispatcher(session).submit('browser.click', { url: testUrl });
    expect(result.values[0]).toEqual({ url: 'https://fixture.test/next', title: 'New document', navigated: true });
  });

  it.each(['captcha', 'blocked', 'http block page'])('still latches NeedsUser for %s after recovery', async reason => {
    const { session, fakes } = setup();
    const fake = fakes[0]!.fake;
    fake.mouse.click.mockImplementationOnce(async () => {
      fake.evaluate.mockImplementationOnce(async () => {
        await fake.goto('https://fixture.test/next');
        if (reason === 'captcha') fake.evidence.challenge = true;
        if (reason === 'blocked') fake.evidence.text = 'Access denied';
        if (reason === 'http block page') {
          fake.evidence.text = 'Too many requests';
          fake.handlers.get('response')![0]!({
            request: () => ({ isNavigationRequest: () => true }),
            frame: () => fake,
            url: fake.url,
            status: () => 429,
          });
        }
        throw new Error('Execution context was destroyed');
      });
    });
    await expect(dispatcher(session).submit('browser.click', { url: testUrl })).rejects.toMatchObject(
      reason === 'http block page' ? { reason: 'blocked', detail: { status: 429, host: 'fixture.test' } } : { reason },
    );
    expect(session.needsUser).toBeInstanceOf(NeedsUser);
    expect(fake.mouse.click).toHaveBeenCalledOnce();
    await expect(dispatcher(session).submit('browser.key', { url: fake.url(), text: 'Enter' })).rejects.toBeInstanceOf(
      NeedsUser,
    );
    expect(fake.keyboard.press).not.toHaveBeenCalled();
  });

  it.each([false, true])('marks navigation even without a race (same URL = %s)', async sameUrl => {
    const { session, fakes } = setup();
    const fake = fakes[0]!.fake;
    const destination = sameUrl ? testUrl : 'https://fixture.test/next';
    fake.mouse.click.mockImplementationOnce(async () => {
      await fake.goto(destination);
    });
    const result = await dispatcher(session).submit('browser.click', { url: testUrl });
    expect(result.values[0]).toEqual({ url: destination, title: 'Fixture', navigated: true });
    expect(fake.waitForLoadState).not.toHaveBeenCalled();
  });

  it('does not mark ordinary input as navigation', async () => {
    const { session, fakes } = setup();
    const result = await dispatcher(session).submit('browser.type', { url: testUrl, text: 'hello' });
    expect(result.values[0]).toEqual({ url: testUrl, title: 'Fixture' });
    expect(fakes[0]!.fake.waitForLoadState).not.toHaveBeenCalled();
  });

  it('does not recover an evidence error before sending input', async () => {
    const { session, fakes } = setup();
    const fake = fakes[0]!.fake;
    fake.evaluate.mockRejectedValueOnce(new Error('Execution context was destroyed'));
    await expect(dispatcher(session).submit('browser.click', { url: testUrl })).rejects.toThrow(
      'Execution context was destroyed',
    );
    expect(fake.mouse.click).not.toHaveBeenCalled();
    expect(fake.waitForLoadState).not.toHaveBeenCalled();
  });

  it('does not hide an unrelated evidence failure after input', async () => {
    const { session, fakes } = setup();
    const fake = fakes[0]!.fake;
    fake.mouse.click.mockImplementationOnce(async () => {
      fake.evaluate.mockRejectedValueOnce(new Error('Broken evidence helper'));
    });
    await expect(dispatcher(session).submit('browser.click', { url: testUrl })).rejects.toThrow(
      'Broken evidence helper',
    );
    expect(fake.waitForLoadState).not.toHaveBeenCalled();
  });

  it('does not recover an input dispatch failure', async () => {
    const { session, fakes } = setup({
      control: {
        run: work => work(),
        action: async () => {
          throw new Error('Target closed');
        },
      },
    });
    await expect(dispatcher(session).submit('browser.key', { url: testUrl, text: 'Enter' })).rejects.toThrow(
      'Browser unavailable',
    );
    expect(fakes[0]!.fake.waitForLoadState).not.toHaveBeenCalled();
  });
});

describe('failed navigation', () => {
  const errorUrl = 'chrome-error://chromewebdata/';
  type Fake = ReturnType<typeof setup>['fakes'][number]['fake'];
  const navigation = (fake: Fake, target: string, outcome: { status?: number; error?: string }) => {
    const request = {
      isNavigationRequest: () => true,
      frame: () => fake,
      url: () => target,
      failure: () => (outcome.error ? { errorText: outcome.error } : null),
    };
    fake.handlers.get('request')![0]!(request);
    if (outcome.status)
      fake.handlers.get('response')![0]!({
        request: () => request,
        frame: () => fake,
        url: () => target,
        status: () => outcome.status,
      });
    else fake.handlers.get('requestfailed')![0]!(request);
  };

  it('explains an HTTP error shown as a browser error page instead of asking for a takeover', async () => {
    let land!: () => Promise<unknown>;
    const { session, fakes } = setup({
      control: {
        run: work => work(),
        action: async () => {
          await land();
        },
      },
    });
    const fake = fakes[0]!.fake;
    const dispatch = dispatcher(session);
    land = async () => {
      navigation(fake, 'https://www.example.org/search', { status: 403 });
      await fake.goto(errorUrl);
    };
    await expect(dispatch.submit('browser.navigate', { url: 'https://www.example.org/search' })).rejects.toThrow(
      'HTTP 403 from www.example.org: the site refused this automated browser; try another entry URL on the site, or ask the user',
    );
    expect(session.needsUser).toBeUndefined();
    await expect(dispatch.submit('browser.read_page', { url: testUrl })).rejects.toThrow(
      'the tab shows a browser error page',
    );
    land = () => fake.goto(testUrl);
    expect((await dispatch.submit('browser.navigate', { url: testUrl })).values[0]).toEqual({
      url: testUrl,
      title: 'Fixture',
    });
  });

  it('names the network error when the console reports a failed navigation', async () => {
    const { session, fakes } = setup({
      control: {
        run: work => work(),
        action: async () => {
          navigation(fakes[0]!.fake, 'https://forms.example.org/start/', { error: 'net::ERR_HTTP2_PROTOCOL_ERROR' });
          await fakes[0]!.fake.goto(errorUrl);
          throw new BrowserControlError('Browser console: navigation failed');
        },
      },
    });
    await expect(
      dispatcher(session).submit('browser.navigate', { url: 'https://forms.example.org/start/' }),
    ).rejects.toThrow(
      'Navigation to forms.example.org failed (net::ERR_HTTP2_PROTOCOL_ERROR); the tab shows a browser error page',
    );
    expect(session.needsUser).toBeUndefined();
  });

  it('does not read a non-HTTP(S) document or latch a takeover for it', async () => {
    const { session, fakes } = setup({
      control: {
        run: work => work(),
        action: async () => {
          await fakes[0]!.fake.goto('about:blank');
        },
      },
    });
    await expect(dispatcher(session).submit('browser.click', { url: testUrl, coordinate: [5, 5] })).rejects.toThrow(
      'The tab is not on an HTTP(S) page',
    );
    expect(session.needsUser).toBeUndefined();
    expect(fakes[0]!.fake.evaluate).toHaveBeenCalledTimes(1);
  });
});
