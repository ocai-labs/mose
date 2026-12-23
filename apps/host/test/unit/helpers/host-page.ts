// The real host on a port, as a page sees it: a config over a temporary state directory, and a page that signs in
// and talks over /ws, recording every message.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ServerMessage } from '@mose/protocol';
import type { Host } from '../../../src/app.ts';
import { defaultWindowPolicy } from '../../../src/chat/window-policy.ts';
import type { HostConfig } from '../../../src/config.ts';

export function config(stateDir: string): HostConfig {
  const webDist = join(stateDir, 'web');
  mkdirSync(webDist, { recursive: true });
  writeFileSync(join(webDist, 'index.html'), '<!doctype html><title>Mose</title>');
  return {
    stateDir,
    port: 0,
    listen: '127.0.0.1',
    lanHosts: [],
    chatgptCallbackHost: '127.0.0.1',
    repoRoot: stateDir,
    webDist,
    box: { project: 'mose-box', composeFile: join(stateDir, 'compose.yaml'), daemonRepo: undefined },
    model: {
      id: 'test/scripted',
      backgroundId: undefined,
      gatewayKey: undefined,
      contextWindow: 128_000,
      contextBudget: 100_000,
      budgetSet: false,
    },
    window: { ...defaultWindowPolicy },
    maxTopicTurns: 3,
    boxUp: false,
  };
}

export async function listen(host: Host) {
  await new Promise<void>(resolve => host.server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(host.server.address() as { port: number }).port}`;
}

export function page(base: string, cookie: string) {
  const messages: ServerMessage[] = [];
  const socket = new WebSocket(`${base.replace('http', 'ws')}/ws`, { headers: { origin: base, cookie } } as never);
  socket.onmessage = event => messages.push(JSON.parse(String(event.data)));
  const opened = new Promise<void>((resolve, reject) => {
    socket.onopen = () => {
      socket.send(JSON.stringify({ t: 'hello', protocol: 1 }));
      resolve();
    };
    socket.onerror = () => reject(new Error('ws failed'));
  });
  const send = (message: object) => socket.send(JSON.stringify(message));
  const of = <T extends ServerMessage['t']>(t: T) =>
    messages.filter((m): m is Extract<ServerMessage, { t: T }> => m.t === t);
  return { messages, socket, opened, send, of, lastTurn: () => of('chat.turn').at(-1) };
}

/** Sets up the account; returns the session cookie. */
export async function signUp(base: string): Promise<string> {
  const setup = await fetch(`${base}/api/auth/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ username: 'ada', password: 'correct horse' }),
  });
  if (setup.status !== 204) throw new Error(`setup failed: ${setup.status}`);
  return setup.headers.get('set-cookie')!.split(';')[0]!;
}
