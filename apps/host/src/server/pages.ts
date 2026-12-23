// The pages' WebSocket (/ws, packages/protocol messages.ts). A page says hello, gets welcome, the main chat's newest
// history with its turn as it is now (chat.reset), the model, who holds the browser, the topic list, the schedules,
// Activity, the takeovers, the agent's identity, the settings and the AI services (each of the last six when the
// host has it); from then on every change is broadcast to every page. A page opens a topic with conversation.load.
// Pages only observe and ask: conversations run in the host whether or not one is open. A conversation's chat.reset
// sent on the host's own account (a new context window moved messages below its divider) goes only to the pages that
// hold that conversation.
//
// Every message kind has one handler (Handlers is a mapped type over ClientMessage, so a new kind does not compile
// without one). The steps they share run once, in #receive: the session check, parsing, hello first, and the error
// fallback, which echoes the request's requestId so the page never waits for a timeout. A page's chat messages
// (chat.send, topic.create, chat.interrupt) apply in the order they came, also when a message's files take a while.
import {
  type ChatFile,
  type ClientMessage,
  type ClientMessageOf,
  ClientMessageSchema,
  type HeartbeatView,
  type Identity,
  MAIN,
  MAX_INPUT,
  MAX_TITLE,
  type ModelState,
  PROTOCOL_VERSION,
  type ScheduleView,
  type ServerMessage,
  type ServerMessageOf,
  type Takeover,
} from '@mose/protocol';
import { type Conversation, InputError } from '../chat/conversation.ts';
import { type Conversations, stamp } from '../chat/conversations.ts';
import type { AttachedFiles } from '../chat/turn-input.ts';
import { linkPreviewCommand } from '../links/preview.ts';
import { MAX_ASSET_BYTES } from '../work/assets.ts';
import { type IncomingImage, type OutgoingImage, parseImages } from '../work/chat-images.ts';
import { UploadRefusal } from '../work/upload-checks.ts';
import type { SavedImages } from '../work/uploads.ts';
import { type DomainDeps, PageDomains, type PageHandlers, refusingAsync } from './page-domains.ts';
import { UNAVAILABLE, UNAVAILABLE_TEXT } from './unavailable.ts';
import type { WebSocketConnection } from './websocket.ts';

/** Room for uploads.add (files up to 30 MB in all, as base64) and a message with its images. */
export const MAX_CLIENT_MESSAGE = 48 * 1024 * 1024;
/** The largest reply a page gets: a workspace file (asset.result) as base64, with room for the rest of its JSON. */
export const MAX_REPLY = Math.ceil(MAX_ASSET_BYTES / 3) * 4 + 64 * 1024;
/**
 * A page that cannot keep up is dropped (it reconnects and gets a fresh chat.reset): this much unsent, the largest
 * reply and 8 MB besides, so a slow link still taking a big file is not dropped by the next broadcast.
 */
export const MAX_BUFFERED = MAX_REPLY + 8 * 1024 * 1024;
/** Link previews one page may have the host read at once; past that it answers busy. */
const MAX_LINK_READS = 2;

export interface PagesDeps extends DomainDeps {
  conversations: Conversations;
  agentName(): string;
  model(): ModelState;
  holder(): 'agent' | 'user' | 'none';
  takeover(): void;
  /** The user hands the browser back (browser.release). */
  handBack(): void;
  /** The browser as the box's console sees it, for `browser.state` after welcome. */
  browser?(): Omit<ServerMessageOf<'browser.state'>, 't'>;
  /** The user answers the page's dialog (browser.dialog). */
  answerDialog?(accept: boolean): void;
  /** The session is still signed in (checked on every message and once a minute). */
  sessionActive(sessionId: string): boolean;
  /** link.preview → link.result (links/preview.ts by default). */
  linkPreview?(message: { requestId: string; url: string }): Promise<ServerMessageOf<'link.result'>>;
  /** The user sent something (chat.send, topic.create): background memory work waits for them to be idle. */
  userActive?(): void;
  /** Every schedule, for `schedules` after welcome. */
  schedules?(): ScheduleView[];
  /** schedule.action; throws InputError for a refusal the user should read. */
  scheduleAction?(scheduleId: string, action: 'pause' | 'resume' | 'cancel' | 'runNow'): void;
  /** The heartbeat (review/morning.ts HeartbeatRow): its row for `heartbeat` after welcome, and heartbeat.action (act
   * throws InputError for a refusal the user should read). */
  heartbeat?: { view(): HeartbeatView | undefined; act(action: 'pause' | 'resume' | 'runNow'): void };
  /** The browser takeovers, for `takeovers` after welcome. */
  takeovers?(): Takeover[];
  /** The agent's identity, for `identity` after welcome. */
  identity?(): Identity;
  log(line: string): void;
}

interface Page {
  ws: WebSocketConnection;
  sessionId: string;
  ready: boolean;
  /** Link previews being read for it. */
  linkReads: number;
  /** The conversations it holds: main from hello, a topic once loaded (or created) there. */
  holds: Set<string>;
  /** Its chat messages still to be taken (#inOrder), and the last one's end. */
  queued: number;
  chat: Promise<void>;
}

/** One handler per message kind; hello is answered before a page is ready, the others after. */
export type Handlers = PageHandlers<Page>;

const requestIdOf = (message: ClientMessage): string | undefined =>
  'requestId' in message ? message.requestId : undefined;

/** The checks a message with text and images gets before it reaches a conversation; its images, checked. */
function checkInput(text: string, images: readonly OutgoingImage[] | undefined): IncomingImage[] {
  if (text.length > MAX_INPUT) throw new InputError(`Messages are limited to ${MAX_INPUT} characters.`);
  if (!images?.length) return [];
  try {
    return parseImages(images);
  } catch (error) {
    if (error instanceof UploadRefusal) throw new InputError(error.message);
    throw error;
  }
}

export class Pages {
  readonly #deps: PagesDeps;
  readonly #pages = new Set<Page>();
  readonly #timer: ReturnType<typeof setInterval>;
  readonly #handlers: Handlers;

  constructor(deps: PagesDeps) {
    this.#deps = deps;
    this.#timer = setInterval(() => this.#expire(), 60_000);
    this.#timer.unref();
    this.#handlers = this.#makeHandlers();
  }

  get count() {
    return this.#pages.size;
  }

  attach(ws: WebSocketConnection, sessionId: string) {
    const page: Page = {
      ws,
      sessionId,
      ready: false,
      linkReads: 0,
      holds: new Set([MAIN]),
      queued: 0,
      chat: Promise.resolve(),
    };
    this.#pages.add(page);
    ws.onText = text => this.#receive(page, text);
    ws.onBinary = () => ws.close(1003, 'text only');
    ws.onClose = () => this.#pages.delete(page);
  }

  /** To every page that said hello (a chat.reset: to those that hold its conversation). */
  broadcast(message: ServerMessage) {
    const text = JSON.stringify(message);
    const only = message.t === 'chat.reset' ? (message.conversation ?? MAIN) : undefined;
    for (const page of this.#pages)
      if (page.ready && (only === undefined || page.holds.has(only))) this.#send(page, text);
  }

  /** Signed out: its pages close (and find the sign-in screen when they reconnect). */
  closeSession(sessionId: string) {
    for (const page of this.#pages) if (page.sessionId === sessionId) page.ws.close(4401, 'signed out');
  }

  close() {
    clearInterval(this.#timer);
    for (const page of this.#pages) page.ws.close(1001, 'host stopping');
  }

  #expire() {
    for (const page of this.#pages) if (!this.#deps.sessionActive(page.sessionId)) page.ws.close(4401, 'session ended');
  }

  #send(page: Page, text: string) {
    if (page.ws.bufferedBytes > MAX_BUFFERED) {
      page.ws.close(1013, 'too slow');
      return;
    }
    page.ws.send(text);
  }

  #reply(page: Page, message: ServerMessage) {
    this.#send(page, JSON.stringify(message));
  }

  #error(page: Page, code: string, message: string, requestId?: string) {
    this.#reply(page, { t: 'error', code, message, ...(requestId ? { requestId } : {}) });
  }

  // The shared steps --------------------------------------------------------------------------------------------

  #receive(page: Page, text: string) {
    if (!this.#deps.sessionActive(page.sessionId)) {
      page.ws.close(4401, 'session ended');
      return;
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      this.#error(page, 'input', 'Not valid JSON.');
      return;
    }
    const parsed = ClientMessageSchema.safeParse(value);
    if (!parsed.success) {
      const requestId = (value as { requestId?: unknown } | null)?.requestId;
      this.#error(
        page,
        'input',
        'Unknown or malformed message.',
        typeof requestId === 'string' ? requestId : undefined,
      );
      return;
    }
    const message = parsed.data;
    const requestId = requestIdOf(message);
    if (message.t !== 'hello' && !page.ready) {
      this.#error(page, 'protocol', 'Say hello first.', requestId);
      return;
    }
    // Files and images on a message (saved in /work) need the workspace: without it such a message is refused as
    // `unavailable` with its requestId, and the page puts it back in the composer.
    if (
      (message.t === 'chat.send' || message.t === 'topic.create') &&
      (message.files?.length || message.images?.length) &&
      !this.#deps.workspace
    )
      return this.#notYet(page, requestId);
    const fail = (error: unknown) => {
      if (error instanceof InputError) this.#error(page, 'input', error.message, requestId);
      else {
        this.#deps.log(`[pages] ${message.t} failed: ${error instanceof Error ? error.message : String(error)}`);
        if (message.t === 'chat.send' || message.t === 'topic.create')
          this.#error(page, 'chat', 'The message could not be sent.', requestId);
        else this.#error(page, 'internal', 'That did not work. Try again.', requestId);
      }
    };
    try {
      const handler = this.#handlers[message.t] as Handlers[typeof message.t];
      const done = handler(page, message as never);
      if (done) done.catch(fail);
    } catch (error) {
      fail(error);
    }
  }

  /** The conversation a message names; a refusal for an unknown one. */
  #conversation(id: string | undefined): Conversation {
    const conversation = this.#deps.conversations.get(id);
    if (!conversation) throw new InputError('There is no such conversation.');
    return conversation;
  }

  // One handler per kind ----------------------------------------------------------------------------------------

  #makeHandlers(): Handlers {
    const { conversations } = this.#deps;
    return {
      ...this.#domainHandlers(),
      ...this.#browserHandlers(),
      hello: (page, message) => {
        if (message.protocol !== PROTOCOL_VERSION) {
          this.#error(
            page,
            'protocol',
            `This page speaks protocol ${message.protocol}; the host speaks ${PROTOCOL_VERSION}. Reload the page.`,
          );
          page.ws.close(4400, 'protocol');
          return;
        }
        this.#reply(page, { t: 'welcome', protocol: PROTOCOL_VERSION, agentName: this.#deps.agentName() });
        this.#reply(page, { t: 'chat.reset', ...conversations.main.snapshot() });
        this.#reply(page, { t: 'chat.model', ...this.#deps.model() });
        this.#reply(page, { t: 'browser.holder', holder: this.#deps.holder() });
        const browser = this.#deps.browser?.();
        if (browser) this.#reply(page, { t: 'browser.state', ...browser });
        this.#reply(page, { t: 'chat.topics', topics: conversations.topics() });
        const schedules = this.#deps.schedules?.();
        if (schedules) this.#reply(page, { t: 'schedules', schedules });
        const heartbeat = this.#deps.heartbeat?.view();
        if (heartbeat) this.#reply(page, { t: 'heartbeat', heartbeat });
        const activity = this.#deps.activity?.view();
        if (activity) this.#reply(page, { t: 'activity', entries: activity.entries, review: activity.review });
        const takeovers = this.#deps.takeovers?.();
        if (takeovers) this.#reply(page, { t: 'takeovers', takeovers });
        const identity = this.#deps.identity?.();
        if (identity) this.#reply(page, { ...identity, t: 'identity' });
        const goals = this.#deps.goals?.list();
        if (goals) this.#reply(page, { t: 'agent.goals', goals });
        const ideas = this.#deps.ideas?.view();
        if (ideas) this.#reply(page, { t: 'agent.ideas', ...ideas });
        // The settings the whole page uses (the avatar, the time zone), without waiting for a Settings page to ask.
        const settings = this.#deps.settings?.state();
        if (settings) this.#reply(page, { t: 'settings', ...settings });
        // The AI services and their uses (whether the composer's microphone can listen).
        const services = this.#deps.providers?.state();
        if (services) this.#reply(page, { t: 'services.state', ...services });
        page.ready = true;
      },
      'chat.send': (page, message) => this.#inOrder(page, () => this.#chatSend(message)),
      // Stop is taken once the turn was told to stop; the page's next message does not wait for the turn to end. A
      // store error while stopping is logged and answered like any other failure.
      'chat.interrupt': async (page, message) => {
        let ended: Promise<void> | undefined;
        await this.#inOrder(page, () => {
          ended = this.#conversation(message.conversation).interrupt();
        });
        await ended;
      },
      'conversation.load': (page, message) => {
        const conversation = this.#conversation(message.conversation);
        page.holds.add(conversation.id);
        this.#reply(
          page,
          stamp({ t: 'chat.reset', ...conversation.snapshot(), requestId: message.requestId }, conversation.id),
        );
      },
      'conversation.older': (page, message) => {
        const conversation = this.#conversation(message.conversation);
        const { items, more } = conversation.older(message.before);
        this.#reply(page, stamp({ t: 'chat.older', requestId: message.requestId, items, more }, conversation.id));
      },
      'topic.create': (page, message) => this.#inOrder(page, () => this.#createTopic(page, message)),
      'topic.update': (_page, message) => {
        if (message.title !== undefined && message.title.length > MAX_TITLE)
          throw new InputError(`Titles are limited to ${MAX_TITLE} characters.`);
        conversations.updateTopic(message.conversation, {
          ...(message.title !== undefined ? { title: message.title } : {}),
          ...(message.pinned !== undefined ? { pinned: message.pinned } : {}),
          ...(message.archived !== undefined ? { archived: message.archived } : {}),
        });
      },
      'topic.delete': async (_page, message) => {
        await conversations.deleteTopic(message.conversation);
      },
      'topic.markRead': (_page, message) => {
        conversations.markRead(message.conversation);
      },
      'link.preview': (page, message) => this.#linkPreview(page, message),
      ...this.#scheduleHandlers(),
    };
  }

  /** A schedule's and the heartbeat's actions: refused when the host has neither. */
  #scheduleHandlers(): Pick<Handlers, 'schedule.action' | 'heartbeat.action'> {
    return {
      // Wired with the scheduler; until then every action is refused.
      'schedule.action': (page, message) => {
        if (!this.#deps.scheduleAction)
          return this.#error(page, 'input', 'Schedules are not available yet.', message.requestId);
        this.#deps.scheduleAction(message.scheduleId, message.action);
      },
      'heartbeat.action': (page, message) => {
        if (!this.#deps.heartbeat)
          return this.#error(page, 'input', 'The heartbeat is not available.', message.requestId);
        this.#deps.heartbeat.act(message.action);
      },
    };
  }

  /**
   * Taking the browser, handing it back and answering its page's dialog. They return nothing: a handler's result is
   * taken for a promise, and the lock's boolean is not one.
   */
  #browserHandlers(): Pick<Handlers, 'browser.takeover' | 'browser.release' | 'browser.dialog'> {
    return {
      'browser.takeover': () => {
        this.#deps.takeover();
      },
      'browser.release': () => {
        this.#deps.handBack();
      },
      'browser.dialog': (_page, message) => {
        this.#deps.answerDialog?.(message.accept);
      },
    };
  }

  /** The page domains beyond the chat (page-domains.ts): those built and those answering `unavailable`. */
  #domainHandlers() {
    return new PageDomains<Page>(this.#deps, {
      reply: (page, message) => this.#reply(page, message),
      notYet: (page, requestId) => this.#notYet(page, requestId),
      conversationId: id => this.#conversation(id).id,
    }).handlers();
  }

  #notYet(page: Page, requestId: string | undefined) {
    this.#error(page, UNAVAILABLE, UNAVAILABLE_TEXT, requestId);
  }

  /**
   * Runs a page's chat message once the ones it sent before were taken (a message's files can take seconds to check
   * while the box's file service starts), so they apply in the order they came; at once when none is waiting.
   */
  #inOrder(page: Page, step: () => Promise<void> | void): Promise<void> {
    const run = page.queued === 0 ? (async () => step())() : page.chat.then(step);
    page.queued++;
    page.chat = run
      .catch(() => {})
      .finally(() => {
        page.queued--;
      });
    return run;
  }

  async #chatSend(message: ClientMessageOf<'chat.send'>) {
    const conversation = this.#conversation(message.conversation);
    const images = checkInput(message.text, message.images);
    this.#deps.userActive?.();
    const files = message.files?.length ? await this.#attach(message.files) : undefined;
    await this.#withImages(images, conversation.id, saved =>
      conversation.send(message.text, {
        stop: message.stop === true,
        ...(message.links ? { links: message.links } : {}),
        ...(files ? { files } : {}),
        ...(saved ? { images: saved.images } : {}),
      }),
    );
    if (files) this.#claim(files, conversation.id);
  }

  // The same checks as chat.send. topic.created answers only once the first message is in; if it cannot be taken, the
  // topic is deleted and only the error (with the requestId) answers.
  async #createTopic(page: Page, message: ClientMessageOf<'topic.create'>) {
    const { conversations } = this.#deps;
    const images = checkInput(message.text, message.images);
    this.#deps.userActive?.();
    // A topic started with files (or images) and no words is named after its first one.
    const topic = conversations.createTopic(
      message.text.trim() ? message.text : (message.files?.[0]?.name ?? images[0]?.name ?? ''),
    );
    try {
      const files = message.files?.length ? await this.#attach(message.files) : undefined;
      await this.#withImages(images, topic.id, saved =>
        topic.send(message.text, { ...(files ? { files } : {}), ...(saved ? { images: saved.images } : {}) }),
      );
      if (files) this.#claim(files, topic.id);
    } catch (error) {
      await conversations
        .deleteTopic(topic.id)
        .catch((cleanup: unknown) =>
          this.#deps.log(
            `[pages] deleting a topic whose first message failed: ${cleanup instanceof Error ? cleanup.message : String(cleanup)}`,
          ),
        );
      throw error;
    }
    page.holds.add(topic.id);
    this.#reply(page, { t: 'topic.created', requestId: message.requestId, conversation: topic.id });
    this.#reply(page, stamp({ t: 'chat.reset', ...topic.snapshot() }, topic.id));
  }

  /** A message's files, taken from the Library (work/uploads.ts); a refusal reaches the page as an `input` error. */
  #attach(files: ChatFile[]): Promise<AttachedFiles> {
    const workspace = this.#deps.workspace;
    // #receive answers a message with files `unavailable` before it gets here without the workspace.
    if (!workspace) throw new InputError(UNAVAILABLE_TEXT);
    return refusingAsync(UploadRefusal, workspace.uploads.attach(files));
  }

  /**
   * Saves a message's images in /work (with their thumbnails) and sends it with them: once it is taken the Library
   * lists them as the conversation's; a message that is refused takes its images back out of /work.
   */
  async #withImages(
    images: readonly IncomingImage[],
    conversation: string,
    send: (saved: SavedImages | undefined) => Promise<void>,
  ): Promise<void> {
    if (!images.length) return send(undefined);
    const uploads = this.#deps.workspace?.uploads;
    // #receive answers a message with images `unavailable` before it gets here without the workspace.
    if (!uploads) throw new InputError(UNAVAILABLE_TEXT);
    const saved = await refusingAsync(UploadRefusal, uploads.saveImages(images));
    try {
      await send(saved);
    } catch (error) {
      await uploads.dropImages(saved);
      throw error;
    }
    uploads.keepImages(saved, conversation);
  }

  /** The message with these files was taken: a Library upload becomes the conversation's it was first sent in. */
  #claim(files: AttachedFiles, conversation: string) {
    this.#deps.workspace?.uploads.claim(files.files, conversation);
  }

  #linkPreview(page: Page, message: ClientMessageOf<'link.preview'>) {
    if (page.linkReads >= MAX_LINK_READS) {
      this.#reply(page, {
        t: 'link.result',
        requestId: message.requestId,
        error: { code: 'busy', message: 'Too many link previews at once. Try again shortly.' },
      });
      return;
    }
    page.linkReads++;
    // One read per URL serves every page asking (preview.ts), so a page that goes away does not cancel it.
    const read = this.#deps.linkPreview ?? (request => linkPreviewCommand(request));
    void read({ requestId: message.requestId, url: message.url })
      .catch(
        (): ServerMessageOf<'link.result'> => ({
          t: 'link.result',
          requestId: message.requestId,
          error: { code: 'unavailable', message: 'The link preview could not be loaded' },
        }),
      )
      .then(reply => {
        if (this.#pages.has(page)) this.#reply(page, reply);
      })
      .finally(() => {
        page.linkReads--;
      });
  }
}
