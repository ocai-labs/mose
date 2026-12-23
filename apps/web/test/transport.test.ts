import { PROTOCOL_VERSION } from '@mose/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeServerMessage, type LinkState } from '@/lib/connection/transport.ts';
import { fakeTransport, settle } from './helpers.tsx';

beforeEach(() => vi.spyOn(console, 'warn').mockImplementation(() => {}));
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the transport', () => {
  it('asks whether the page is signed in before it opens the socket, then says hello', async () => {
    let checks = 0;
    const { transport, sockets } = fakeTransport({
      signedIn: async () => {
        checks++;
        return true;
      },
    });
    const links: LinkState[] = [];
    transport.onLink(link => links.push(link));
    transport.start();
    expect(sockets).toHaveLength(0);
    await settle();
    expect(checks).toBe(1);
    expect(sockets).toHaveLength(1);
    expect(transport.link).toBe('connecting');
    sockets[0]!.open();
    expect(transport.link).toBe('open');
    expect(links).toEqual(['open']);
    expect(sockets[0]!.sent).toEqual([{ t: 'hello', protocol: PROTOCOL_VERSION }]);
  });

  it('sends only while open', async () => {
    const { transport, sockets } = fakeTransport();
    expect(transport.send({ t: 'chat.interrupt' })).toBe(false);
    transport.start();
    await settle();
    expect(transport.send({ t: 'chat.interrupt' })).toBe(false);
    sockets[0]!.open();
    expect(transport.send({ t: 'chat.interrupt' })).toBe(true);
    expect(sockets[0]!.sent.at(-1)).toEqual({ t: 'chat.interrupt' });
  });

  it('matches an answer to its request by requestId, and the rest goes to listeners', async () => {
    const { transport, sockets } = fakeTransport();
    const heard: string[] = [];
    transport.onMessage(message => heard.push(message.t));
    transport.start();
    await settle();
    const socket = sockets[0]!;
    socket.open();
    const first = transport.request({ t: 'conversation.older', before: 'a' });
    const second = transport.request({ t: 'conversation.older', before: 'b' });
    const [one, two] = socket.sent.slice(1) as { requestId: string }[];
    expect(one!.requestId).not.toBe(two!.requestId);
    socket.receive({ t: 'chat.older', requestId: two!.requestId, items: [], more: false });
    socket.receive({ t: 'error', code: 'internal', message: 'No such item', requestId: one!.requestId });
    socket.receive({ t: 'browser.holder', holder: 'user' });
    await expect(second).resolves.toMatchObject({ t: 'chat.older', more: false });
    await expect(first).rejects.toThrow('No such item');
    expect(heard).toEqual(['browser.holder']);
  });

  it('rejects a request it cannot send, and the pending ones when the socket closes', async () => {
    const { transport, sockets } = fakeTransport();
    await expect(transport.request({ t: 'conversation.older', before: 'a' })).rejects.toThrow('Not connected');
    transport.start();
    await settle();
    sockets[0]!.open();
    const pending = transport.request({ t: 'conversation.older', before: 'a' });
    sockets[0]!.drop();
    await expect(pending).rejects.toThrow('Connection lost');
  });

  it('times a request out', async () => {
    vi.useFakeTimers();
    const { transport, sockets } = fakeTransport({ requestTimeoutMs: 100 });
    transport.start();
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]!.open();
    const pending = transport.request({ t: 'conversation.older', before: 'a' });
    const failed = expect(pending).rejects.toThrow('Request timed out');
    await vi.advanceTimersByTimeAsync(100);
    await failed;
  });

  it('reconnects 2 s after the socket closes, checking the sign-in again', async () => {
    vi.useFakeTimers();
    let checks = 0;
    const { transport, sockets } = fakeTransport({
      signedIn: async () => {
        checks++;
        return true;
      },
    });
    transport.start();
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]!.open();
    sockets[0]!.drop();
    expect(transport.link).toBe('connecting');
    await vi.advanceTimersByTimeAsync(1999);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(checks).toBe(2);
    expect(sockets).toHaveLength(2);
    // A late event from the old socket changes nothing.
    sockets[0]!.open();
    expect(transport.link).toBe('connecting');
  });

  it('shows the host as unreachable while the status check fails, and keeps trying', async () => {
    vi.useFakeTimers();
    let up = false;
    const { transport, sockets } = fakeTransport({
      signedIn: async () => {
        if (!up) throw new Error('down');
        return true;
      },
    });
    transport.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.link).toBe('unreachable');
    expect(sockets).toHaveLength(0);
    up = true;
    await vi.advanceTimersByTimeAsync(2000);
    expect(transport.link).toBe('connecting');
    expect(sockets).toHaveLength(1);
  });

  it('goes back to sign-in when the session ended, and stops', async () => {
    vi.useFakeTimers();
    const { transport, sockets, signedOut } = fakeTransport({ signedIn: async () => false });
    transport.start();
    await vi.advanceTimersByTimeAsync(5000);
    expect(signedOut).toEqual([1]);
    expect(sockets).toHaveLength(0);
  });

  it('stops for good: no reconnect after stop', async () => {
    vi.useFakeTimers();
    const { transport, sockets } = fakeTransport();
    transport.start();
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]!.open();
    transport.stop();
    expect(sockets[0]!.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sockets).toHaveLength(1);
  });
});

describe('a frame from the host', () => {
  it('is a known, well-formed message, or dropped', () => {
    expect(decodeServerMessage('{"t":"browser.holder","holder":"agent"}')).toEqual({
      t: 'browser.holder',
      holder: 'agent',
    });
    expect(decodeServerMessage('not json')).toBeUndefined();
    expect(decodeServerMessage('{"t":"browser.holder","holder":"cat"}')).toBeUndefined();
    expect(decodeServerMessage('{"t":"something.newer"}')).toBeUndefined();
    expect(decodeServerMessage(new ArrayBuffer(4))).toBeUndefined();
  });
});
