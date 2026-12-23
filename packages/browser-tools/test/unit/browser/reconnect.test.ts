import { EventEmitter } from 'node:events';
import { type Browser, chromium } from 'playwright-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectBrowser } from '../../../src/browser/connect.ts';
import { BrowserControlError } from '../../../src/browser/control.ts';
import { BrowserToolError, type ElementRecord } from '../../../src/browser/elements.ts';
import { BrowserToolRunner, type RunnerMessage } from '../../../src/browser/runner-protocol.ts';
import { browserToolDescriptors } from '../../../src/browser/tool-schemas.ts';
import type { BrowserSession } from '../../../src/browser/tools.ts';
import { dispatcher, fakeControl, fakePage, testUrl } from './fake.ts';

function fakeBrowser(urls = [testUrl]) {
  const events = new EventEmitter();
  const context = new EventEmitter();
  const pages = urls.map(fakePage);
  let alive = true;
  const browser = {
    contexts: () => [{ pages: () => pages.map(item => item.page), on: context.on.bind(context) }],
    isConnected: () => alive,
    on: events.on.bind(events),
    close: vi.fn(async () => {
      alive = false;
      events.emit('disconnected');
    }),
  };
  return {
    browser: browser as unknown as Browser,
    pages,
    close: browser.close,
    /** The default context's dialog event, as Playwright emits it. */
    openDialog: (dialog: unknown) => context.emit('dialog', dialog),
    loseConnection: () => {
      alive = false;
    },
    disconnect: () => {
      alive = false;
      events.emit('disconnected');
    },
  };
}
const element: ElementRecord = {
  path: [0],
  role: 'button',
  name: 'Continue',
  rect: { x: 10, y: 10, width: 80, height: 40 },
  viewport: { width: 1280, height: 711 },
  hit: true,
};
const open = () => connectBrowser({ control: fakeControl });
const execute = (session: BrowserSession, name = 'read_page', args: Record<string, unknown> = { url: testUrl }) =>
  dispatcher(session).submit(`browser.${name}`, args);
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('CDP reconnect', () => {
  it('connects on demand, re-selects the console page, and forgets old cursor and document state', async () => {
    const first = fakeBrowser();
    const next = fakeBrowser(['https://fixture.test/other', testUrl]);
    const connect = vi
      .spyOn(chromium, 'connectOverCDP')
      .mockResolvedValueOnce(first.browser)
      .mockResolvedValueOnce(next.browser);
    const session = await connectBrowser({ control: { ...fakeControl, consoleUrl: testUrl } });
    await execute(session, 'click', { url: testUrl, coordinate: [30, 40] });
    first.disconnect();
    expect(connect).toHaveBeenCalledTimes(1);
    expect(session.currentUrl).toBe('');
    expect((await execute(session, 'read_page', { url: testUrl, view: 'cursor' })).values[0]).toEqual({
      url: testUrl,
      coordinate: [0, 0],
    });
    expect(connect).toHaveBeenLastCalledWith('http://browser-cdp:9222', { noDefaults: true, timeout: 1500 });
    expect(next.pages[0]!.fake.evaluate).not.toHaveBeenCalled();
    expect(next.pages[1]!.fake.evaluate).toHaveBeenCalled();
    await session.close();
    expect(next.close).toHaveBeenCalledOnce();
  });

  it("hands the context's dialogs to the session, so Playwright does not dismiss them itself", async () => {
    const browser = fakeBrowser();
    vi.spyOn(chromium, 'connectOverCDP').mockResolvedValueOnce(browser.browser);
    const session = await connectBrowser({ control: fakeControl });
    const dismiss = vi.fn(async () => {});
    browser.openDialog({ type: () => 'confirm', dismiss, accept: vi.fn() });
    expect(dismiss).not.toHaveBeenCalled();
    await execute(session, 'read_page', { url: testUrl });
    expect(dismiss).toHaveBeenCalledOnce();
    await session.close();
  });

  it('rejects pre-reconnect ids before inspecting a page and never reuses them', async () => {
    const first = fakeBrowser();
    const next = fakeBrowser(['about:blank']);
    first.pages[0]!.fake.elements.push(element);
    next.pages[0]!.fake.elements.push(element);
    vi.spyOn(chromium, 'connectOverCDP').mockResolvedValueOnce(first.browser).mockResolvedValueOnce(next.browser);
    const session = await open();
    await execute(session, 'snapshot');
    first.disconnect();
    for (const name of ['click', 'type']) {
      await expect(
        execute(session, name, { url: testUrl, element: 'e1', ...(name === 'type' ? { text: 'hello' } : {}) }),
      ).rejects.toThrow(
        'Browser reconnected: previous element ids are invalid; take a new snapshot and use the new ids',
      );
    }
    expect(next.pages[0]!.fake.evaluate).not.toHaveBeenCalled();
    await execute(session, 'navigate', { url: testUrl });
    expect((await execute(session, 'snapshot')).values[0]).toMatchObject({ elements: [{ id: 'e2' }] });
    await execute(session, 'click', { url: testUrl, element: 'e2' });
    await expect(execute(session, 'click', { url: testUrl, element: 'e1' })).rejects.toThrow(
      'previous element ids are invalid',
    );
    expect(session.needsUser).toBeUndefined();
    await session.close();
  });

  it.each([
    'Target page, context or browser has been closed',
    'Connection closed',
    'Session closed',
    'Browser console: browser disconnected',
  ])('detects a closed connection from a failed call: %s', async message => {
    const first = fakeBrowser();
    const next = fakeBrowser();
    const connect = vi
      .spyOn(chromium, 'connectOverCDP')
      .mockResolvedValueOnce(first.browser)
      .mockResolvedValueOnce(next.browser);
    const session = await open();
    first.pages[0]!.fake.evaluate.mockRejectedValueOnce(new Error(message));
    await expect(execute(session)).rejects.toBeInstanceOf(BrowserToolError);
    expect(connect).toHaveBeenCalledTimes(1);
    await expect(execute(session)).resolves.toMatchObject({ values: [{ text: 'Visible fixture page' }] });
    expect(first.close).toHaveBeenCalledOnce();
    await session.close();
  });

  it('does not hide disconnects in post-input document recovery or replay the input', async () => {
    const first = fakeBrowser();
    const next = fakeBrowser();
    vi.spyOn(chromium, 'connectOverCDP').mockResolvedValueOnce(first.browser).mockResolvedValueOnce(next.browser);
    const session = await open();
    first.pages[0]!.fake.mouse.click.mockImplementationOnce(async () => {
      first.loseConnection();
      first.pages[0]!.fake.evaluate.mockRejectedValue(new Error('Target closed'));
    });
    await expect(execute(session, 'click', { url: testUrl, coordinate: [10, 10] })).rejects.toThrow(
      'Browser unavailable',
    );
    await execute(session);
    expect(first.pages[0]!.fake.mouse.click).toHaveBeenCalledOnce();
    expect(next.pages[0]!.fake.mouse.click).not.toHaveBeenCalled();
    await session.close();
  });

  it('ends a pending page read on disconnect and blocks its late input after reconnect', async () => {
    const first = fakeBrowser();
    const next = fakeBrowser();
    vi.spyOn(chromium, 'connectOverCDP').mockResolvedValueOnce(first.browser).mockResolvedValueOnce(next.browser);
    const session = await open();
    let finish!: () => void;
    const started = new Promise<void>(resolve => {
      first.pages[0]!.fake.evaluate.mockImplementationOnce(() => {
        resolve();
        return new Promise(done => {
          finish = () => done(first.pages[0]!.fake.evidence);
        });
      });
    });
    const pending = execute(session, 'click', { url: testUrl, coordinate: [10, 10] });
    const failed = expect(pending).rejects.toThrow('Browser unavailable');
    await started;
    first.disconnect();
    await failed;
    await execute(session);
    finish();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(first.pages[0]!.fake.mouse.move).not.toHaveBeenCalled();
    expect(first.pages[0]!.fake.mouse.click).not.toHaveBeenCalled();
    await session.close();
  });

  it('bounds hanging reconnect attempts, discards late connections, and retries on the next call', async () => {
    vi.useFakeTimers();
    const first = fakeBrowser();
    const late = fakeBrowser();
    const next = fakeBrowser();
    let finish!: (browser: Browser) => void;
    const connect = vi
      .spyOn(chromium, 'connectOverCDP')
      .mockResolvedValueOnce(first.browser)
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            finish = resolve;
          }),
      )
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValueOnce(next.browser);
    const session = await open();
    first.disconnect();
    const failed = expect(execute(session)).rejects.toThrow('Browser unavailable');
    await vi.advanceTimersByTimeAsync(3150);
    await failed;
    expect(connect).toHaveBeenCalledTimes(3);
    expect(session.needsUser).toBeUndefined();
    await execute(session);
    finish(late.browser);
    await vi.advanceTimersByTimeAsync(0);
    expect(late.close).toHaveBeenCalledOnce();
    expect(next.close).not.toHaveBeenCalled();
    await execute(session);
    expect(connect).toHaveBeenCalledTimes(4);
    await session.close();
  });

  it('retries a refused endpoint within the call and ignores old browser events', async () => {
    vi.useFakeTimers();
    const first = fakeBrowser();
    const next = fakeBrowser();
    const connect = vi
      .spyOn(chromium, 'connectOverCDP')
      .mockResolvedValueOnce(first.browser)
      .mockRejectedValueOnce(new Error('endpoint private details'))
      .mockResolvedValueOnce(next.browser);
    const session = await open();
    first.disconnect();
    const call = execute(session);
    await vi.advanceTimersByTimeAsync(150);
    await call;
    first.disconnect();
    await execute(session);
    expect(connect).toHaveBeenCalledTimes(3);
    await session.close();
  });

  it('returns reconnect errors as ordinary runner results, then keeps serving calls', async () => {
    vi.useFakeTimers();
    const first = fakeBrowser();
    const next = fakeBrowser();
    first.pages[0]!.fake.elements.push(element);
    vi.spyOn(chromium, 'connectOverCDP')
      .mockResolvedValueOnce(first.browser)
      .mockRejectedValueOnce(new Error('private endpoint'))
      .mockRejectedValueOnce(new BrowserControlError('closed'))
      .mockResolvedValueOnce(next.browser);
    const session = await open();
    await execute(session, 'snapshot');
    const messages: RunnerMessage[] = [];
    const runner = new BrowserToolRunner({
      tools: browserToolDescriptors,
      open: async () => ({ session, closeControl: () => {} }),
      send: message => {
        messages.push(message);
      },
      log: () => {},
    });
    await runner.start();
    first.disconnect();
    const call = (id: number, tool = 'browser_read_page', args: Record<string, unknown> = { url: testUrl }) =>
      runner.write(Buffer.from(`${JSON.stringify({ t: 'call', id, tool, args })}\n`));
    call(1);
    await vi.advanceTimersByTimeAsync(150);
    await runner.idle();
    call(2, 'browser_click', { url: testUrl, element: 'e1' });
    await runner.idle();
    call(3);
    await runner.idle();
    expect(messages.slice(1)).toEqual([
      {
        t: 'result',
        id: 1,
        success: false,
        content: [{ type: 'text', text: expect.stringContaining('Browser unavailable') }],
      },
      {
        t: 'result',
        id: 2,
        success: false,
        content: [{ type: 'text', text: expect.stringContaining('previous element ids are invalid') }],
      },
      {
        t: 'result',
        id: 3,
        success: true,
        content: [{ type: 'text', text: expect.stringContaining('Visible fixture page') }],
      },
    ]);
    expect(runner.failed).toBe(false);
    await runner.close();
  });

  it('never reconnects an explicitly closed session', async () => {
    const first = fakeBrowser();
    const connect = vi.spyOn(chromium, 'connectOverCDP').mockResolvedValue(first.browser);
    const session = await open();
    await session.close();
    await expect(execute(session)).rejects.toThrow('Browser connection closed');
    expect(connect).toHaveBeenCalledOnce();
  });

  it('discards a reconnect that finishes after the session closes', async () => {
    const first = fakeBrowser();
    const late = fakeBrowser();
    let finish!: (browser: Browser) => void;
    let started!: () => void;
    const connecting = new Promise<void>(resolve => {
      started = resolve;
    });
    const connect = vi
      .spyOn(chromium, 'connectOverCDP')
      .mockResolvedValueOnce(first.browser)
      .mockImplementationOnce(() => {
        started();
        return new Promise(resolve => {
          finish = resolve;
        });
      });
    const session = await open();
    first.disconnect();
    const failed = expect(execute(session)).rejects.toThrow('Browser unavailable');
    await connecting;
    await session.close();
    finish(late.browser);
    await failed;
    expect(late.close).toHaveBeenCalledOnce();
    expect(connect).toHaveBeenCalledTimes(2);
  });
});
