import { describe, expect, it, vi } from 'vitest';
import type { BrowserControl } from '../../../src/browser/control.ts';
import { BrowserToolRunner, type RunnerMessage } from '../../../src/browser/runner-protocol.ts';
import { browserToolDescriptors } from '../../../src/browser/tool-schemas.ts';
import { BrowserCallEnded, NeedsUser } from '../../../src/contracts.ts';
import { setup, testUrl } from './fake.ts';

const tool = (session: ReturnType<typeof setup>['session'], name: string) =>
  session.tools().find(item => item.name === name)!;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe('a browser call ended early (the user sent a new message)', () => {
  it('ends a long wait at once', async () => {
    const h = setup();
    h.fakes[0]!.fake.waitForTimeout.mockImplementation(() => new Promise(() => {}));
    const controller = new AbortController();
    const call = tool(h.session, 'browser.wait').execute({ url: testUrl, duration: 5 }, { signal: controller.signal });
    await sleep(5);
    controller.abort();
    await expect(call).rejects.toBeInstanceOf(BrowserCallEnded);
  });

  it('ends a navigation that is still waiting for its load', async () => {
    const control: BrowserControl = { run: action => action(), action: vi.fn(async () => {}) };
    const s = setup({ control });
    s.fakes[0]!.fake.waitForLoadState.mockImplementation(() => new Promise(() => {}));
    const controller = new AbortController();
    const call = tool(s.session, 'browser.navigate').execute(
      { url: 'https://fixture.test/next' },
      { signal: controller.signal },
    );
    await sleep(5);
    controller.abort();
    await expect(call).rejects.toBeInstanceOf(BrowserCallEnded);
  });

  it('sends no further input once ended, but still releases what it pressed', async () => {
    const controller = new AbortController();
    const commands: Record<string, unknown>[] = [];
    const control: BrowserControl = {
      run: action => action(),
      action: vi.fn(async (_url: string, command: Record<string, unknown>) => {
        commands.push(command);
        if (command.type === 'mousePressed') controller.abort();
      }),
    };
    const h = setup({ control });
    await expect(
      tool(h.session, 'browser.click').execute(
        { url: testUrl, coordinate: [10, 10], count: 3 },
        { signal: controller.signal },
      ),
    ).rejects.toBeInstanceOf(BrowserCallEnded);
    expect(commands.map(command => command.type)).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);
  });

  it('does not run at all when already ended, and does not latch anything', async () => {
    const h = setup();
    const controller = new AbortController();
    controller.abort();
    await expect(
      tool(h.session, 'browser.navigate').execute({ url: 'https://fixture.test/x' }, { signal: controller.signal }),
    ).rejects.toBeInstanceOf(BrowserCallEnded);
    expect(h.fakes[0]!.fake.goto).not.toHaveBeenCalled();
    expect(h.session.needsUser).toBeUndefined();
    // Later calls without a signal work as before.
    await expect(tool(h.session, 'browser.read_page').execute({ url: testUrl })).resolves.toHaveLength(1);
  });

  it('reports where the tab is', async () => {
    const { session } = setup();
    expect((await session.trustedEndedEarly())[0]).toEqual({ endedEarly: true, url: testUrl, title: 'Fixture' });
  });
});

describe('runner cancel messages', () => {
  function harness(control?: BrowserControl) {
    const fixture = setup(control ? { control } : {});
    const messages: RunnerMessage[] = [];
    const runner = new BrowserToolRunner({
      tools: browserToolDescriptors,
      open: async () => ({ session: fixture.session, closeControl: () => {} }),
      send: message => {
        messages.push(JSON.parse(JSON.stringify(message)) as RunnerMessage);
      },
      log: () => {},
    });
    const write = (message: unknown) => runner.write(Buffer.from(`${JSON.stringify(message)}\n`));
    return { ...fixture, messages, runner, write };
  }

  it('answers a cancelled call at once with the tab, and runs the next call only after it settled', async () => {
    let finish!: () => void;
    // The console's navigation wait ignores the abort; the ended call settles when it returns.
    const control: BrowserControl = {
      run: action => action(),
      action: () =>
        new Promise<void>(resolve => {
          finish = resolve;
        }),
    };
    const h = harness(control);
    await h.runner.start();
    h.write({ t: 'call', id: 1, tool: 'browser_navigate', args: { url: 'https://fixture.test/next' } });
    h.write({ t: 'call', id: 2, tool: 'browser_read_page', args: { url: testUrl } });
    await sleep(5);
    h.write({ t: 'cancel', id: 1 });
    await sleep(5);
    expect(h.messages.slice(1)).toEqual([
      {
        t: 'result',
        id: 1,
        success: false,
        content: [{ type: 'text', text: JSON.stringify({ endedEarly: true, url: testUrl, title: 'Fixture' }) }],
      },
    ]);
    finish();
    await h.runner.idle();
    expect(h.messages.slice(1).map(message => message.t === 'result' && [message.id, message.success])).toEqual([
      [1, false],
      [2, true],
    ]);
    await h.runner.close();
  });

  it('answers a queued cancelled call without running it', async () => {
    const h = harness();
    await h.runner.start();
    let finish!: () => void;
    h.fakes[0]!.fake.waitForTimeout.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          finish = resolve;
        }),
    );
    h.write({ t: 'call', id: 1, tool: 'browser_wait', args: { url: testUrl, duration: 5 } });
    h.write({ t: 'call', id: 2, tool: 'browser_navigate', args: { url: 'https://fixture.test/next' } });
    h.write({ t: 'cancel', id: 2 });
    await sleep(5);
    finish();
    await h.runner.idle();
    expect(h.fakes[0]!.fake.goto).not.toHaveBeenCalled();
    expect(h.messages.at(-1)).toMatchObject({
      t: 'result',
      id: 2,
      success: false,
      content: [{ type: 'text', text: expect.stringContaining('endedEarly') }],
    });
    await h.runner.close();
  });

  it('keeps a NeedsUser that the ended call hits afterwards for the next call', async () => {
    let fail!: (error: Error) => void;
    // The console takes the navigation, then reports the user took over while it was still loading.
    const control: BrowserControl = {
      run: action => action(),
      action: () =>
        new Promise<void>((_resolve, reject) => {
          fail = reject;
        }),
    };
    const h = harness(control);
    await h.runner.start();
    h.write({ t: 'call', id: 1, tool: 'browser_navigate', args: { url: 'https://fixture.test/next' } });
    await sleep(5);
    h.write({ t: 'cancel', id: 1 });
    await sleep(5);
    fail(new NeedsUser('unexpected', 'revoked', { control: 'revoked' }));
    h.write({ t: 'call', id: 2, tool: 'browser_read_page', args: { url: testUrl } });
    await h.runner.idle();
    expect(h.messages.at(-1)).toMatchObject({
      t: 'result',
      id: 2,
      success: false,
      needsUser: 'unexpected',
      detail: { control: 'revoked' },
    });
    await h.runner.close();
  });
});
