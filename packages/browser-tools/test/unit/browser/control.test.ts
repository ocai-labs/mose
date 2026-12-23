import { EventEmitter } from 'node:events';
import type net from 'node:net';
import { expect, it, vi } from 'vitest';
import { BrowserControlError, SocketBrowserControl } from '../../../src/browser/control.ts';
import { BrowserToolError } from '../../../src/browser/elements.ts';
import { NeedsUser } from '../../../src/contracts.ts';
import { setup, testUrl } from './fake.ts';

function consoleSocket(
  reply: (request: any) => any,
  options: { timeoutMs?: number; connected?: boolean } = { timeoutMs: 20 },
) {
  const requests: any[] = [];
  const socket = new EventEmitter() as EventEmitter & {
    setEncoding: () => void;
    write: (line: string) => void;
    destroy: () => void;
  };
  socket.setEncoding = () => {};
  socket.destroy = vi.fn(() => {
    socket.emit('close');
  });
  socket.write = line => {
    const request = JSON.parse(line);
    requests.push(request);
    const response = reply(request);
    queueMicrotask(() => {
      if (response !== undefined)
        socket.emit(
          'data',
          typeof response === 'string' ? response : `${JSON.stringify({ id: request.id, ...response })}\n`,
        );
    });
  };
  const control = new SocketBrowserControl({
    connect: () => {
      if (options.connected !== false) queueMicrotask(() => socket.emit('connect'));
      return socket as net.Socket;
    },
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
  return { control, socket, requests };
}
const normal = (request: any) => ({
  t: request.t,
  epoch: 1,
  url: testUrl,
  viewport: { clientWidth: 1280, clientHeight: 720 },
});

it.each(['bad-message', 'failed', 'not-in-control'])(
  'classifies console %s as NeedsUser or a control failure',
  async code => {
    const { control } = consoleSocket(request => ({ t: 'error', code, id: request.id }));
    await expect(control.run(async () => {})).rejects.toBeInstanceOf(
      code === 'not-in-control' ? NeedsUser : BrowserControlError,
    );
    control.close();
  },
);
it('rejects malformed socket lines without crashing and destroys the socket', async () => {
  const { control, socket } = consoleSocket(() => '{bad JSON\n');
  await expect(control.run(async () => {})).rejects.toBeInstanceOf(BrowserControlError);
  expect(socket.destroy).toHaveBeenCalled();
});
it.each(['close', 'error', 'timeout'])('treats socket %s as infrastructure failure', async event => {
  const { control, socket } = consoleSocket(() => {
    if (event !== 'timeout') queueMicrotask(() => socket.emit(event));
    return undefined;
  });
  await expect(control.run(async () => {})).rejects.toBeInstanceOf(BrowserControlError);
  control.close();
});
it('rejects a takeover promptly through NeedsUser without running work or closing the socket', async () => {
  let user = true;
  const { control, socket, requests } = consoleSocket(request =>
    user ? { t: 'error', code: 'not-in-control' } : normal(request),
  );
  const work = vi.fn(async () => {});
  await expect(control.run(work)).rejects.toMatchObject({ reason: 'unexpected', detail: { control: 'revoked' } });
  expect(work).not.toHaveBeenCalled();
  expect(socket.destroy).not.toHaveBeenCalled();
  expect(requests.map(request => request.t)).toEqual(['lease.begin']);
  user = false;
  await control.run(work);
  expect(work).toHaveBeenCalledOnce();
  control.close();
});
it.each(['connect', 'lease.begin', 'lease.action', 'lease.check', 'lease.end'])(
  'bounds the default %s wait below the host watchdog',
  async pending => {
    vi.useFakeTimers();
    try {
      const { control, socket } = consoleSocket(request => (request.t === pending ? undefined : normal(request)), {
        connected: pending !== 'connect',
      });
      const run = control.run(async () => {
        if (pending === 'lease.action') await control.action(testUrl, { kind: 'text', text: 'x' });
      });
      const settled =
        pending === 'lease.end'
          ? expect(run).resolves.toBeUndefined()
          : expect(run).rejects.toBeInstanceOf(BrowserControlError);
      // Includes a fresh connect and lease.end cleanup after a lost lease.check reply.
      await vi.advanceTimersByTimeAsync(25_000);
      await settled;
      expect(socket.destroy).toHaveBeenCalled();
      control.close();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  },
);
it('selects the console page and tolerates a missing legacy lease URL', async () => {
  const { control } = consoleSocket(normal);
  await control.display();
  const other = 'https://fixture.test/other';
  const { session, fakes } = setup({ control, urls: [other, testUrl] });
  expect(session.currentUrl).toBe(testUrl);
  await session
    .tools()
    .find(t => t.name === 'browser.read_page')!
    .execute({ url: testUrl });
  expect(fakes[1]!.fake.evaluate).toHaveBeenCalled();
  expect(fakes[0]!.fake.evaluate).not.toHaveBeenCalled();
  control.close();
  const legacy = consoleSocket(request => {
    const { url: _url, ...reply } = normal(request);
    return reply;
  });
  await legacy.control.display();
  expect(legacy.control.consoleUrl).toBe('');
  legacy.control.close();
});
it('detects epoch changes after display and ends the lease without sending input', async () => {
  let begins = 0;
  const { control, requests } = consoleSocket(request => ({
    ...normal(request),
    epoch: request.t === 'lease.begin' ? ++begins : begins,
  }));
  await control.display();
  await expect(control.run(() => control.action(testUrl, { kind: 'text', text: 'never' }))).rejects.toMatchObject({
    reason: 'unexpected',
    detail: { control: 'intervened' },
  });
  expect(requests.filter(r => r.t === 'lease.action')).toEqual([]);
  expect(requests.at(-1).t).toBe('lease.end');
  control.close();
});
it.each([
  ['bad-message', 'stale page', BrowserToolError, 'The tab moved to another site before the action ran'],
  ['failed', 'no page', BrowserControlError, 'Browser console: no page'],
  [
    'failed',
    'CDP timeout: Page.getLayoutMetrics',
    BrowserControlError,
    'Browser console: CDP timeout on Page.getLayoutMetrics',
  ],
  [
    'failed',
    'CDP {"code":-32000,"message":"secret https://private.example"}',
    BrowserControlError,
    'Browser console: CDP error -32000',
  ],
  ['failed', 'navigation failed', BrowserControlError, 'Browser console: navigation failed'],
  [
    'failed',
    'net::ERR_X at https://private.example/?q=secret',
    BrowserControlError,
    'Browser console: control request failed',
  ],
] as const)('maps console %s "%s" to a fixed message', async (code, message, type, text) => {
  const { control } = consoleSocket(request =>
    request.t === 'lease.action' ? { t: 'error', code, message } : normal(request),
  );
  await control.display();
  const error = await control
    .run(() => control.action(testUrl, { kind: 'text', text: 'x' }))
    .catch((error: Error) => error);
  expect(error).toBeInstanceOf(type);
  expect((error as Error).message).toContain(text);
  expect((error as Error).message).not.toContain('secret');
  control.close();
});
