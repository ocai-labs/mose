// Shared by the tests: a socket the test drives, a session on it, and the conversation rendered to markup.
import { type ChatItem, MAIN, type ServerMessage, type Topic, type TurnState } from '@mose/protocol';
import { renderToStaticMarkup } from 'react-dom/server';
import { Messages } from '@/components/chat-view/messages.tsx';
import { EMPTY_CHAT } from '@/lib/connection/chat-slice.ts';
import { AppContext } from '@/lib/connection/context.ts';
import { Session } from '@/lib/connection/session.ts';
import { type SocketLike, Transport, type TransportOptions } from '@/lib/connection/transport.ts';

export class FakeSocket implements SocketLike {
  readyState = 0;
  sent: unknown[] = [];
  closed = false;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;

  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.closed = true;
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  receive(message: ServerMessage | Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
  drop() {
    this.readyState = 3;
    this.onclose?.({});
  }
}

/** A transport whose sockets the test opens; `sockets` lists every one it asked for. */
export function fakeTransport(options: Partial<TransportOptions> = {}) {
  const sockets: FakeSocket[] = [];
  const signedOut: number[] = [];
  const transport = new Transport({
    openSocket: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    signedIn: async () => true,
    onSignedOut: () => signedOut.push(1),
    ...options,
  });
  return { transport, sockets, signedOut };
}

/** Lets the transport's status check (a promise) settle. */
export const settle = () => new Promise(resolve => setTimeout(resolve, 0));

export const at = '2026-12-01T10:00:00Z';
export const user = (id: string, text: string): ChatItem => ({ id, kind: 'user', text, at });
export const agent = (
  id: string,
  text: string,
  extra: Partial<Extract<ChatItem, { kind: 'agent' }>> = {},
): ChatItem => ({
  id,
  kind: 'agent',
  text,
  done: true,
  ...extra,
});
export const step = (id: string, tool: string, extra: Partial<Extract<ChatItem, { kind: 'tool' }>> = {}) =>
  ({ id, kind: 'tool', tool, done: true, ...extra }) as Extract<ChatItem, { kind: 'tool' }>;
export const turnOf = (phase: TurnState['phase'], extra: Partial<TurnState> = {}): TurnState => ({
  seq: 1,
  phase,
  canInterrupt: phase !== 'idle',
  input: 'send',
  ...extra,
});

/** The conversation as the page draws it, the agent named Jason. */
export function renderMessages(turn: TurnState | undefined, items: ChatItem[]) {
  const session = new Session(fakeTransport().transport);
  const chat = { ...EMPTY_CHAT, items, turn, loaded: true };
  session.store.set(state => ({ ...state, link: 'open', agentName: 'Jason', conversations: { [MAIN]: chat } }));
  const noop = () => {};
  return renderToStaticMarkup(
    <AppContext value={{ session }}>
      <Messages chat={chat} compact={false} onOpenBrowser={noop} onReply={noop} />
    </AppContext>,
  );
}

/** A topic as chat.topics lists it. */
export const topicOf = (id: string, extra: Partial<Topic> = {}): Topic => ({
  id,
  title: `Topic ${id}`,
  createdAt: at,
  updatedAt: at,
  pinned: false,
  archived: false,
  unread: false,
  busy: false,
  waiting: false,
  ...extra,
});
