import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { superviseRunner } from '../../../src/browser/runner-lifecycle.ts';

afterEach(() => {
  vi.useRealTimers();
});
function harness(close: () => Promise<void> = async () => {}) {
  const input = new EventEmitter(),
    output = new EventEmitter(),
    signals = new EventEmitter();
  const exit = vi.fn(),
    closeSpy = vi.fn(close),
    onData = vi.fn();
  const lifecycle = superviseRunner({
    input,
    output,
    signals,
    onData,
    close: closeSpy,
    exit,
    code: () => 0,
    graceMs: 50,
  });
  return { input, output, signals, exit, close: closeSpy, onData, lifecycle };
}

it.each(['end', 'close', 'error'])('closes the browser and exits once when stdin emits %s', async event => {
  const h = harness();
  h.input.emit(event, new Error('x'));
  h.input.emit('close');
  await vi.waitFor(() => expect(h.exit).toHaveBeenCalledWith(0));
  expect(h.close).toHaveBeenCalledOnce();
});

it('exits through the watchdog when closing the browser connection hangs', async () => {
  vi.useFakeTimers();
  const h = harness(() => new Promise(() => {}));
  h.input.emit('end');
  await vi.advanceTimersByTimeAsync(49);
  expect(h.exit).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(h.exit).toHaveBeenCalledWith(0);
});

it('treats stdout errors and termination signals as failures', async () => {
  const a = harness();
  a.output.emit('error', new Error('EPIPE'));
  await vi.waitFor(() => expect(a.exit).toHaveBeenCalledWith(1));
  const b = harness();
  b.signals.emit('SIGTERM');
  await vi.waitFor(() => expect(b.exit).toHaveBeenCalledWith(1));
});

it('consumes stdin from the start so a runner stuck connecting still sees end of input', async () => {
  const { PassThrough } = await import('node:stream');
  const input = new PassThrough(),
    exit = vi.fn(),
    onData = vi.fn();
  superviseRunner({
    input,
    output: new EventEmitter(),
    signals: new EventEmitter(),
    onData,
    close: () => new Promise(() => {}),
    exit,
    code: () => 0,
    graceMs: 20,
  });
  input.write('{"t":"resume"}\n');
  input.end();
  await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
  expect(Buffer.concat(onData.mock.calls.map(call => call[0])).toString()).toBe('{"t":"resume"}\n');
});

it('keeps an explicit exit code and shares one shutdown', async () => {
  const h = harness();
  await Promise.all([h.lifecycle.shutdown(1), h.lifecycle.shutdown(0)]);
  h.input.emit('end');
  expect(h.exit).toHaveBeenCalledTimes(1);
  expect(h.exit).toHaveBeenCalledWith(1);
});
