// A tiny stand-in for the host, to try the page without apps/host: /api/auth/* and /ws as @mose/protocol says, with
// a scripted agent (mock-chat.ts). Dev only (vite --config dev/vite.config.ts); never part of the build. /vnc is not
// mocked; /voice answers with a scripted transcript (mock-voice.ts).
//
// There are a few side chats to open, rename, pin, archive and delete; + makes a new one from its first message. Say
// anything and the agent "browses" two steps and answers. Special messages:
//   wait      the browser waits for the user (a sign-in; in a side chat the list marks it); Take over and hand
//             back end it
//   nomodel   the next turns are blocked: no model is set up ("model" again clears it)
//   long      a long Markdown answer (a table, code, a mermaid diagram)
//   media     an answer with two pictures, a file and a link, each a message of its own
//   window    the host starts a new context window first: a divider with the summary it carried over
//   refuse    the host refuses the message (error with its requestId): it goes back to the composer
//   remind, task, quiet   scheduled reminders and tasks (mock-schedules.ts); the schedules list follows hello
//   review, quiet review, due review  the morning review in main, now or after main is busy a while (mock-feed.ts);
//             Activity, the takeovers and the identity follow hello
//   choice, questions, signin, card   request cards waiting for the user's answer (mock-requests.ts)
// The Library, previews, System Files, search, settings, request cards and Activity's entry detail (mock-feed.ts) each
// have their own handlers (mock-domains.ts).
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { type ClientMessage, ClientMessageSchema, isMain, MAIN, MAX_INPUT, MAX_TITLE } from '@mose/protocol';
import type { Plugin } from 'vite';
import {
  browser,
  type Client,
  clients,
  conversations,
  createTopic,
  idle,
  PAGE,
  resetOf,
  runTurn,
  sendTopics,
  setHolder,
  setTurn,
  tag,
  topicById,
  topics,
  userMessage,
} from './mock-chat.ts';
import { domainMessage, domainsHello, domainsHttp, domainTurn } from './mock-domains.ts';
import {
  activityMessage,
  identityMessage,
  reviewCommand,
  seen,
  takeoverChanged,
  takeoversMessage,
  turnDone,
} from './mock-feed.ts';
import { dropSchedules, scheduleAction, scheduleCommand, schedulesMessage } from './mock-schedules.ts';
import { acceptSocket } from './mock-socket.ts';
import { voiceUpgrade } from './mock-voice.ts';

/** A conversation's chat.reset to one page (echoing a conversation.load's id). */
function reset(client: Client, id: string, requestId?: string) {
  const message = resetOf(id, requestId);
  if (message) client.send(message);
}

/** A refusal of the page's message, as the host's InputError: code 'input', with the message's requestId. */
function refuse(client: Client, message: string, requestId?: string) {
  client.send({ t: 'error', code: 'input', message, ...(requestId ? { requestId } : {}) });
}

/** A conversation the page names (absent or MAIN: main), or a refusal back to it. */
function known(client: Client, conversation: string | undefined, requestId?: string): string | undefined {
  const id = conversation ?? MAIN;
  if (conversations.has(id)) return id;
  refuse(client, 'There is no such conversation.', requestId);
}

/** Refused messages: too long, or the word "refuse". */
function refusal(text: string): string | undefined {
  if (text.length > MAX_INPUT) return 'That message is too long.';
  if (text.trim() === 'refuse') return 'The host refused this message (mock).';
}

/** welcome, main's history, the model, the browser's holder, the topic list, the schedules and the right panel's
 * Activity, takeovers and identity; from then on the page hears broadcasts. */
function hello(client: Client, protocol: number) {
  client.send({ t: 'welcome', protocol, agentName: 'Mose' });
  reset(client, MAIN);
  client.send({ t: 'chat.model', model: 'gpt-6.2-sol' });
  client.send({ t: 'browser.holder', holder: browser.holder });
  client.send({ t: 'chat.topics', topics: [...topics].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) });
  client.send(schedulesMessage());
  client.send(activityMessage());
  client.send(takeoversMessage());
  client.send(identityMessage());
  domainsHello(client);
  clients.add(client);
}

function chatSend(client: Client, message: Extract<ClientMessage, { t: 'chat.send' }>) {
  const command = message.text.trim();
  if (command === 'nomodel' || command === 'model') {
    browser.noModel = command === 'nomodel';
    for (const id of conversations.keys()) if (!conversations.get(id)!.running) setTurn(id, idle());
    return;
  }
  if (reviewCommand(message.text)) return;
  const id = known(client, message.conversation, message.requestId);
  if (!id) return;
  const refused = refusal(message.text);
  if (refused) return refuse(client, refused, message.requestId);
  seen(id);
  const turn = domainTurn(message.text) ?? scheduleCommand(message.text) ?? runTurn;
  userMessage(id, message.text, message, message.stop, recorded(turn));
}

/** A turn's script, with its Activity row once it ends (a topic's waits in the feed until the user sees it). */
const recorded =
  (script: (id: string, text: string) => Promise<void>) =>
  async (id: string, text: string): Promise<void> => {
    await script(id, text);
    turnDone(id, text);
  };

function interrupt(id: string) {
  const conversation = conversations.get(id);
  if (!conversation?.running) return;
  conversation.running.cancelled = true;
  conversation.running = undefined;
  setTurn(id, {
    ...conversation.turn,
    phase: 'stopping',
    canInterrupt: false,
    activity: { key: 'stopping', text: 'Stopping…' },
  });
  setTimeout(() => {
    setHolder('none');
    setTurn(id, idle('interrupted'));
  }, 600);
}

/** A new topic, made by its first message: once that message is in it, topic.created and then its chat.reset go to
 * the asking page. A refused first message leaves no topic, only the error. */
function topicCreate(client: Client, message: Extract<ClientMessage, { t: 'topic.create' }>) {
  setTimeout(() => {
    const refused = refusal(message.text);
    if (refused) return refuse(client, refused, message.requestId);
    // A topic started with files only is named after its first file.
    const id = createTopic(message.text || message.files?.[0]?.name || '');
    userMessage(id, message.text, message, false, recorded(runTurn));
    client.holds.add(id);
    client.send({ t: 'topic.created', requestId: message.requestId, conversation: id });
    reset(client, id);
  }, 300);
}

/** Rename, pin or archive. A title is one line; an empty or over-long one is refused, not cut. */
function topicUpdate(client: Client, message: Extract<ClientMessage, { t: 'topic.update' }>) {
  const topic = topicById(message.conversation);
  if (!topic) return void known(client, message.conversation, message.requestId);
  if (message.title !== undefined) {
    if (message.title.length > MAX_TITLE)
      return refuse(client, `Titles are limited to ${MAX_TITLE} characters.`, message.requestId);
    const title = message.title.replace(/\s+/g, ' ').trim();
    if (!title) return refuse(client, 'The title is empty.', message.requestId);
    topic.title = title;
  }
  if (message.pinned !== undefined) topic.pinned = message.pinned;
  if (message.archived !== undefined) topic.archived = message.archived;
  sendTopics();
}

function topicDelete(client: Client, message: Extract<ClientMessage, { t: 'topic.delete' }>) {
  if (isMain(message.conversation)) return refuse(client, 'The main chat cannot be deleted.', message.requestId);
  const index = topics.findIndex(topic => topic.id === message.conversation);
  if (index < 0) return void known(client, message.conversation, message.requestId);
  interrupt(message.conversation);
  topics.splice(index, 1);
  conversations.delete(message.conversation);
  sendTopics();
  dropSchedules(message.conversation);
}

function linkPreview(client: Client, message: Extract<ClientMessage, { t: 'link.preview' }>) {
  let url: URL;
  try {
    url = new URL(message.url);
  } catch {
    client.send({
      t: 'link.result',
      requestId: message.requestId,
      error: { code: 'invalid_path', message: 'Not a link' },
    });
    return;
  }
  const site = url.hostname.replace(/^www\./, '');
  const page = url.pathname.replace(/^\/|\/$/g, '').replace(/[-_/]+/g, ' ') || site;
  setTimeout(
    () =>
      client.send({
        t: 'link.result',
        requestId: message.requestId,
        preview: {
          url: message.url,
          title: page.replace(/^\w/, letter => letter.toUpperCase()),
          description: `A page on ${site}, previewed by the mock host.`,
          site,
        },
      }),
    200,
  );
}

function receive(client: Client, message: ClientMessage) {
  if (message.t !== 'hello' && !clients.has(client)) {
    const requestId = 'requestId' in message ? message.requestId : undefined;
    client.send({ t: 'error', code: 'protocol', message: 'Say hello first.', ...(requestId ? { requestId } : {}) });
    return;
  }
  switch (message.t) {
    case 'hello':
      return hello(client, message.protocol);
    case 'conversation.load': {
      // A moment's wait, so the page's Loading… shows.
      setTimeout(() => {
        const id = known(client, message.conversation, message.requestId);
        if (!id) return;
        client.holds.add(id);
        seen(id);
        reset(client, id, message.requestId);
      }, 200);
      return;
    }
    case 'conversation.older': {
      const id = known(client, message.conversation, message.requestId);
      if (!id) return;
      const { history } = conversations.get(id)!;
      const at = history.findIndex(item => item.id === message.before);
      const items = at > 0 ? history.slice(Math.max(0, at - PAGE), at) : [];
      setTimeout(
        () => client.send({ t: 'chat.older', requestId: message.requestId, items, more: at - PAGE > 0, ...tag(id) }),
        400,
      );
      return;
    }
    case 'chat.send':
      return chatSend(client, message);
    case 'chat.interrupt': {
      const id = known(client, message.conversation);
      if (id) interrupt(id);
      return;
    }
    case 'topic.create':
      return topicCreate(client, message);
    case 'topic.update':
      return topicUpdate(client, message);
    case 'topic.delete':
      return topicDelete(client, message);
    case 'topic.markRead': {
      seen(message.conversation);
      const topic = topicById(message.conversation);
      if (topic?.unread) {
        topic.unread = false;
        sendTopics();
      }
      return;
    }
    case 'link.preview':
      return linkPreview(client, message);
    case 'schedule.action':
      return scheduleAction(client, message);
    case 'browser.takeover':
    case 'browser.release':
      return browserHandover(message.t === 'browser.takeover');
    // The Library, previews, System Files, search, settings and request cards: each domain's own file.
    default:
      return domainMessage(client, message);
  }
}

/** Take over or hand back: the turn waiting for the user (if any) goes on once the browser is handed back. */
function browserHandover(takeover: boolean) {
  const waiting = [...conversations].find(([, conversation]) => conversation.turn.pending);
  const running = [...conversations.values()].some(conversation => conversation.running);
  setHolder(takeover ? 'user' : running ? 'agent' : 'none');
  takeoverChanged(takeover, waiting?.[0]);
  if (!waiting) return;
  const [id, { turn }] = waiting;
  if (takeover) setTurn(id, { ...turn, pending: { ...turn.pending!, holder: 'user' } });
  else {
    const { pending: _pending, ...rest } = turn;
    setTurn(id, { ...rest, activity: { key: 'tool', text: 'Reading page…' } });
  }
}

// HTTP and the upgrade ---------------------------------------------------------------------------------------------

let account: { username: string; password: string } | undefined;
const sessions = new Set<string>();
const cookieOf = (request: IncomingMessage) => /(?:^|;\s*)mose-session=([^;]+)/.exec(request.headers.cookie ?? '')?.[1];
const signedIn = (request: IncomingMessage) => {
  const id = cookieOf(request);
  return id !== undefined && sessions.has(id);
};

function readBody(request: IncomingMessage): Promise<{ username?: string; password?: string }> {
  return new Promise(resolve => {
    let text = '';
    request.on('data', chunk => {
      text += chunk;
    });
    request.on('end', () => {
      try {
        resolve(JSON.parse(text));
      } catch {
        resolve({});
      }
    });
  });
}

function json(response: ServerResponse, status: number, body?: unknown, cookie?: string) {
  response.statusCode = status;
  if (cookie) response.setHeader('set-cookie', cookie);
  if (body === undefined) response.end();
  else {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(body));
  }
}

async function auth(request: IncomingMessage, response: ServerResponse) {
  const path = request.url?.split('?')[0];
  if (path === '/api/auth/status')
    return json(response, 200, {
      setup: !account,
      signedIn: signedIn(request),
      ...(account && signedIn(request) ? { username: account.username } : {}),
    });
  if (path === '/api/auth/logout') {
    sessions.delete(cookieOf(request) ?? '');
    return json(response, 204, undefined, 'mose-session=; Path=/; Max-Age=0');
  }
  const body = await readBody(request);
  if (path === '/api/auth/setup') {
    if (account) return json(response, 409, { error: 'account-exists' });
    if (!body.username || !body.password || body.password.length < 8) return json(response, 400, { error: 'invalid' });
    account = { username: body.username, password: body.password };
  } else if (path === '/api/auth/login') {
    if (!account || body.username !== account.username || body.password !== account.password)
      return json(response, 401, { error: 'invalid-credentials' });
  } else return json(response, 404, { error: 'not-found' });
  const id = randomUUID();
  sessions.add(id);
  json(response, 204, undefined, `mose-session=${id}; Path=/; HttpOnly; SameSite=Strict`);
}

function upgrade(request: IncomingMessage, socket: Duplex) {
  if (!signedIn(request)) {
    socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
    return;
  }
  // Not in `clients` (no broadcasts) until it says hello.
  const client: Client = { send: message => write(JSON.stringify(message)), holds: new Set([MAIN]) };
  const write = acceptSocket(
    request,
    socket,
    text => {
      // Checked as the real host checks it: a malformed message is dropped with a warning.
      const parsed = ClientMessageSchema.safeParse(JSON.parse(text));
      if (parsed.success) receive(client, parsed.data);
      else console.warn('[mock-host] dropped an invalid message', parsed.error.issues.slice(0, 3));
    },
    () => clients.delete(client),
  );
}

export function mockHost(): Plugin {
  return {
    name: 'mose-mock-host',
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url?.startsWith('/api/auth/')) void auth(request, response);
        else if (!domainsHttp(request, response)) next();
      });
      server.httpServer?.on('upgrade', (request: IncomingMessage, socket: Duplex) => {
        if (request.url === '/ws') upgrade(request, socket);
        else if (request.url === '/voice') {
          if (signedIn(request)) voiceUpgrade(request, socket);
          else socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
        }
      });
    },
  };
}
