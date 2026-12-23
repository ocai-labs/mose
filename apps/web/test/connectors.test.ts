import { type Connector, type ConnectorsState, MAX_CONNECTORS } from '@mose/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pollConnectors } from '@/components/settings/connectors.tsx';
import { UnavailableError } from '@/lib/connection/domain.ts';
import { Session } from '@/lib/connection/session.ts';
import {
  canAddConnector,
  connectorNote,
  connectorStatus,
  connectorsPending,
  connectorTrouble,
  serverAddressProblem,
} from '@/lib/connectors.ts';
import { type FakeSocket, fakeTransport, settle } from './helpers.tsx';

const row = (extra: Partial<Connector>): Connector => ({
  id: 'custom_notion',
  name: 'Notion',
  state: 'working',
  detail: 'mcp.notion.com',
  ...extra,
});
const state = (servers: Connector[]): ConnectorsState => ({ servers, updatedAt: '2026-12-01T00:00:00Z' });

describe('connectors page helpers', () => {
  it('shows where a working server is, and problems', () => {
    expect(connectorNote(row({}))).toBe('mcp.notion.com');
    expect(connectorNote(row({ state: 'off' }))).toBe('Turned off');
    expect(connectorNote(row({ state: 'starting' }))).toBe('Connecting…');
    expect(connectorNote(row({ state: 'error', detail: 'handshake failed' }))).toBe('Not working');
    // A state from a newer host reads as not working.
    expect(connectorNote(row({ state: 'paused' }))).toBe('Not working');
  });

  it('marks only problems as trouble', () => {
    expect(['working', 'off', 'starting', 'error', 'paused'].map(s => connectorTrouble(row({ state: s })))).toEqual([
      false,
      false,
      false,
      true,
      true,
    ]);
  });

  it('says in one sentence what the agent can do with it', () => {
    expect(connectorStatus(row({}))).toBe('Connected to mcp.notion.com. The agent can use it.');
    expect(connectorStatus(row({ state: 'off' }))).toBe('Turned off. The agent does not use it.');
    expect(connectorStatus(row({ state: 'error', detail: 'handshake failed' }))).toBe('Not working: handshake failed');
    expect(connectorStatus({ id: 'x', name: 'X', state: 'error' })).toBe('Not working.');
  });

  it('waits while a server connects', () => {
    expect(connectorsPending(undefined)).toBe(false);
    expect(connectorsPending(state([row({})]))).toBe(false);
    expect(connectorsPending(state([row({}), row({ id: 'b', state: 'starting' })]))).toBe(true);
  });

  it('takes https addresses only, and at most MAX_CONNECTORS servers', () => {
    expect(serverAddressProblem('https://mcp.example.com/mcp')).toBeUndefined();
    expect(serverAddressProblem(' https://mcp.example.com ')).toBeUndefined();
    expect(serverAddressProblem('http://mcp.example.com')).toBe('The server address must start with https://.');
    expect(serverAddressProblem('mcp.example.com')).toBe('That is not a web address. It starts with https://.');
    const full = Array.from({ length: MAX_CONNECTORS }, (_, index) => row({ id: `s${index}` }));
    expect(canAddConnector(state(full.slice(1)))).toBe(true);
    expect(canAddConnector(state(full))).toBe(false);
  });
});

describe('connectors over the connection', () => {
  it('lists, adds, turns off and removes a server, each answered with the whole list', async () => {
    const { transport, sockets } = fakeTransport();
    const session = new Session(transport);
    session.start();
    await settle();
    const socket = sockets[0]! as FakeSocket;
    socket.open();
    const settings = session.domains.settings;
    const last = () => socket.sent.at(-1) as { t: string; requestId: string };
    const answer = (servers: Connector[]) =>
      socket.receive({ t: 'connectors.state', requestId: last().requestId, servers, updatedAt: 'x' });

    const listed = settings.connectors();
    expect(last()).toEqual({ t: 'connectors.get', requestId: expect.any(String) });
    answer([]);
    await expect(listed).resolves.toEqual({ servers: [], updatedAt: 'x' });

    const added = settings.addConnector('Notion', 'https://mcp.notion.com/mcp');
    expect(last()).toMatchObject({ t: 'connectors.addServer', name: 'Notion', url: 'https://mcp.notion.com/mcp' });
    answer([row({ state: 'starting' })]);
    expect((await added).servers).toHaveLength(1);

    const off = settings.setConnectorEnabled('custom_notion', false);
    expect(last()).toMatchObject({ t: 'connectors.setEnabled', id: 'custom_notion', enabled: false });
    answer([row({ state: 'off' })]);
    expect((await off).servers[0]?.state).toBe('off');

    const removed = settings.removeConnector('custom_notion');
    expect(last()).toMatchObject({ t: 'connectors.removeServer', id: 'custom_notion' });
    answer([]);
    expect((await removed).servers).toEqual([]);
  });
});

describe('asking again while a server connects', () => {
  afterEach(() => vi.useRealTimers());
  const options = { every: 3000, limit: 20_000 };
  /** An ask the test answers: `answer(i, …)` settles the i-th one. */
  function host() {
    const asks: { resolve(state: ConnectorsState): void; reject(failure: Error): void }[] = [];
    const ask = () => new Promise<ConnectorsState>((resolve, reject) => asks.push({ resolve, reject }));
    return { asks, ask };
  }
  const starting = state([row({ state: 'starting' })]);
  const working = state([row({})]);

  it('asks the next time 3 s after an answer lands, never while one is out, however slow the host', async () => {
    vi.useFakeTimers();
    const { asks, ask } = host();
    const shown: ConnectorsState[] = [];
    const stop = pollConnectors(ask, next => shown.push(next), options);
    expect(asks).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(3000);
    expect(asks).toHaveLength(1);
    // The host takes 10 s: nothing else is asked meanwhile, and its answer is still shown.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(asks).toHaveLength(1);
    asks[0]!.resolve(starting);
    await vi.advanceTimersByTimeAsync(0);
    expect(shown).toEqual([starting]);
    await vi.advanceTimersByTimeAsync(2999);
    expect(asks).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(asks).toHaveLength(2);
    asks[1]!.resolve(working);
    await vi.advanceTimersByTimeAsync(10_000);
    // Nothing connects any more: it stops.
    expect(shown).toEqual([starting, working]);
    expect(asks).toHaveLength(2);
    stop();
  });

  it('drops an answer that lands after it was stopped (an action answered meanwhile)', async () => {
    vi.useFakeTimers();
    const { asks, ask } = host();
    const shown: ConnectorsState[] = [];
    const stop = pollConnectors(ask, next => shown.push(next), options);
    await vi.advanceTimersByTimeAsync(3000);
    stop();
    asks[0]!.resolve(working);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(shown).toEqual([]);
    expect(asks).toHaveLength(1);
  });

  it('gives up after the time limit, and when the host has not built connectors', async () => {
    vi.useFakeTimers();
    const slow = host();
    pollConnectors(slow.ask, () => {}, options);
    for (let i = 0; i < 10; i++) {
      await vi.advanceTimersByTimeAsync(3000);
      slow.asks.at(-1)?.resolve(starting);
    }
    // 20 s at 3 s apart: six asks, then no more.
    expect(slow.asks).toHaveLength(6);

    const missing = host();
    pollConnectors(missing.ask, () => {}, options);
    await vi.advanceTimersByTimeAsync(3000);
    missing.asks[0]!.reject(new UnavailableError('settings', 'Not yet'));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(missing.asks).toHaveLength(1);
  });

  it('keeps asking after a failure, until the limit', async () => {
    vi.useFakeTimers();
    const { asks, ask } = host();
    pollConnectors(ask, () => {}, options);
    await vi.advanceTimersByTimeAsync(3000);
    asks[0]!.reject(new Error('Request timed out'));
    await vi.advanceTimersByTimeAsync(3000);
    expect(asks).toHaveLength(2);
  });
});
