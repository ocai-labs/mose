// The signed-in page's link to its host: the transport's messages reduced into one store, and the actions the UI
// takes. What each part of the state means lives with its reducer (app-state.ts, and chat-slice.ts per conversation).
import type { AgentNotice, ChatFile, ClientMessage, LinkPreview, ServerMessage } from '@mose/protocol';
import { isMain, MAIN, MAX_FILES, MAX_IMAGES, MAX_INPUT } from '@mose/protocol';
import type { OutgoingImage, PreparedImage } from '@/lib/chat/images.ts';
import { cleanTitle } from '@/lib/chat/topics.ts';
import { desktopState } from '@/lib/desktop-notices.ts';
import { t } from '@/lib/i18n.ts';
import { type AppState, appReducer, INITIAL_STATE, linkChanged, toastAdded, toastDismissed } from './app-state.ts';
import { olderArrived } from './chat-slice.ts';
import { conversationOf, NEW_TOPIC, updateConversation } from './conversations.ts';
import { UNAVAILABLE } from './domain.ts';
import { createDomains, type Domains } from './domains.ts';
import { ComposerFiles } from './files-message.ts';
import { createStore, type Store } from './store.ts';
import { HostError, type Transport } from './transport.ts';

export type { AppState, NoticeToast } from './app-state.ts';
export { appReducer, INITIAL_STATE } from './app-state.ts';

/** How long the failure toast stays. */
export const FAIL_MS = 4000;
/** How long a notice (agent.notify) stays popped up, counted while the page is in front. */
export const NOTICE_MS = 10_000;
/** How long a tab in the background waits to hear that a tab in front has the notice before its desktop notification. */
export const CROSS_TAB_MS = 300;
/** How long a notice another tab had is remembered. */
const HEARD_MS = 60_000;
/** Before asking a busy host for a link preview again. */
const PREVIEW_RETRY_MS = 500;

/** At most this many sent messages are remembered for putting back (the host shows or refuses them quickly). */
const MAX_REMEMBERED = 50;

export type ScheduleAction = Extract<ClientMessage, { t: 'schedule.action' }>['action'];
export type HeartbeatAction = Extract<ClientMessage, { t: 'heartbeat.action' }>['action'];
type TopicChange = Partial<Record<'pinned' | 'archived', boolean>> & { title?: string };
/** An image from the composer: what goes out, and its tile's picture when it is put back. */
type ComposerImage = OutgoingImage & { thumb?: string };
/** A refused message as it goes back to its composer. */
type Unsent = (text: string, images: readonly PreparedImage[]) => void;

/** Whether the page is in front, and when it comes back there; the document's by default (tests pass their own). */
export interface PageVisibility {
  visible(): boolean;
  onVisible(listener: () => void): void;
}

const documentVisibility: PageVisibility = {
  visible: () => typeof document === 'undefined' || document.visibilityState === 'visible',
  onVisible: listener => {
    if (typeof document === 'undefined') return;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') listener();
    });
  },
};

/** Desktop notifications: the browser's by default (tests pass their own). */
export interface DesktopNotices {
  /** The user turned them on with the button in Upcoming, and the browser allows them (desktop-notices.ts). */
  allowed(): boolean;
  /** One notification; onClick when it is clicked. */
  show(notice: AgentNotice, onClick: () => void): void;
}

/** A notice's identity across tabs: every tab gets the same agent.notify. */
export const noticeId = (notice: AgentNotice) => `${notice.kind}|${notice.conversation}|${notice.at}`;

const browserNotices: DesktopNotices = {
  allowed: () => desktopState() === 'on',
  show(notice, onClick) {
    try {
      // The tag folds the same notice from several tabs in the background into one notification.
      const desktop = new Notification(noticeTitle(notice), { body: notice.text, tag: `mose|${noticeId(notice)}` });
      desktop.onclick = () => {
        window.focus();
        desktop.close();
        onClick();
      };
    } catch {
      /* Some browsers only allow notifications from a service worker. */
    }
  },
};

/** A notice's heading: a reminder says it is one with its title; the review has its own name (the host's is English). */
export const noticeTitle = (notice: AgentNotice) =>
  notice.kind === 'reminder' ? t('Reminder: {title}', { title: notice.title }) : t('Morning review');

/**
 * The page's other tabs: a tab in front says which notices it showed (or kept quiet because its conversation is open),
 * so a tab in the background does not also send a desktop notification for them.
 */
export interface NoticeChannel {
  post(id: string): void;
  onHeard(listener: (id: string) => void): void;
}

/** BroadcastChannel between this origin's tabs; none where there is no such thing (tests, old browsers). */
function browserChannel(): NoticeChannel | undefined {
  if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') return undefined;
  try {
    const channel = new BroadcastChannel('mose-notices');
    return {
      post: id => channel.postMessage(id),
      onHeard: listener =>
        channel.addEventListener('message', event => {
          if (typeof event.data === 'string') listener(event.data);
        }),
    };
  } catch {
    return undefined;
  }
}

const sameConversation = (a: string, b: string) => a === b || (isMain(a) && isMain(b));

export class Session {
  readonly store: Store<AppState> = createStore(INITIAL_STATE);
  /** The Library, previews, System Files, search, settings and request cards (domains.ts). */
  readonly domains: Domains;
  /** The documents and folders in each conversation's composer, and a message with files on its way. */
  readonly files: ComposerFiles = new ComposerFiles(this);
  readonly #transport: Transport;
  #failKey = 0;
  #failTimer: ReturnType<typeof setTimeout> | undefined;
  #nextRequest = 0;
  /** Messages sent and not yet shown by the host, by requestId: an error that echoes the id puts the text back. */
  #sends = new Map<string, { conversation: string; text: string }>();
  /** The mounted composer of each conversation; a refused message for one that is not mounted waits in #drafts. */
  #unsent = new Map<string, Unsent>();
  #drafts = new Map<string, string>();
  #draftImages = new Map<string, readonly PreparedImage[]>();
  /** Topics asked for with conversation.load on this socket, until their chat.reset or error: the load's requestId. */
  #loading = new Map<string, string>();
  /** From welcome to the topic list after it: the open topic is opened once the list says it still exists. */
  #awaitingTopics = false;
  readonly #visibility: PageVisibility;
  readonly #desktop: DesktopNotices;
  readonly #channel: NoticeChannel | undefined;
  #toastKey = 0;
  /** Each notice's closing timer, by its key; one that came while the page was in the background waits for it. */
  #toastTimers = new Map<number, ReturnType<typeof setTimeout>>();
  #toastsWaiting = new Set<number>();
  /** The notices other tabs had (noticeId), and when they said so. */
  #heard = new Map<string, number>();
  /** Link previews by URL, for as long as the page is open (previewLink). */
  #previews = new Map<string, Promise<LinkPreview>>();
  #openListeners = new Set<(conversation: string) => void>();

  constructor(
    transport: Transport,
    visibility: PageVisibility = documentVisibility,
    desktop: DesktopNotices = browserNotices,
    channel: NoticeChannel | undefined = browserChannel(),
  ) {
    this.#transport = transport;
    this.domains = createDomains({
      request: (message, timeoutMs) => transport.request(message, timeoutMs),
      get: this.store.get,
      set: this.store.set,
    });
    this.#visibility = visibility;
    this.#desktop = desktop;
    this.#channel = channel;
    channel?.onHeard(id => this.#hear(id));
    transport.onLink(link => {
      if (link !== 'open') {
        this.#loading.clear();
        this.#awaitingTopics = false;
      }
      this.store.set(state => linkChanged(state, link));
    });
    transport.onMessage(message => this.#receive(message));
    visibility.onVisible(() => {
      this.#markRead();
      this.#startWaitingToasts();
    });
    // A notice closes once its conversation is the one shown, however it got there.
    let shown = this.store.get().current;
    this.store.subscribe(() => {
      const current = this.store.get().current;
      if (current === shown) return;
      shown = current;
      for (const toast of this.store.get().toasts)
        if (sameConversation(toast.notice.conversation, current)) this.dismissToast(toast.key);
    });
  }

  start() {
    this.#transport.start();
  }

  stop() {
    this.#transport.stop();
  }

  #receive(message: ServerMessage) {
    if (message.t === 'error') {
      // Something the host has not built yet: its domain's request marks it (domain.ts); it is never a failure. A
      // message it cannot take yet (one with files) still goes back to its composer.
      if (message.code === UNAVAILABLE) return this.#refused(message.requestId);
      const text = hostErrorText(message.message);
      this.fail(text);
      this.#refused(message.requestId);
      this.#loadFailed(message.requestId, text);
      return;
    }
    if (message.t === 'chat.item' && message.item.kind === 'user') this.#shown(conversationOf(message));
    if (message.t === 'chat.reset') this.#loaded(conversationOf(message));
    if (message.t === 'agent.notify') {
      const { t: _t, ...notice } = message;
      this.#notify(notice);
      return;
    }
    this.store.set(state => appReducer(state, message));
    // Main's history comes after welcome unasked; the open topic is asked for again once the list after welcome says
    // it still exists (deleted meanwhile, the page goes back to main).
    if (message.t === 'welcome') this.#awaitingTopics = true;
    if (message.t !== 'chat.topics') return;
    if (this.#awaitingTopics) {
      this.#awaitingTopics = false;
      this.#reopen();
    } else this.#markRead();
  }

  /** What the main area shows: MAIN, a topic (loaded the first time on this socket, its unread mark cleared), or NEW_TOPIC. */
  open(conversation: string) {
    this.store.set(state => (state.current === conversation ? state : { ...state, current: conversation }));
    this.#openCurrent();
    for (const listener of this.#openListeners) listener(conversation);
  }

  /** Hears every open, the one already shown included: wherever a conversation is opened, the page shows the chat. */
  onOpen(listener: (conversation: string) => void): () => void {
    this.#openListeners.add(listener);
    return () => this.#openListeners.delete(listener);
  }

  #openCurrent() {
    const { current, conversations } = this.store.get();
    if (current === MAIN || current === NEW_TOPIC || this.#awaitingTopics) return;
    if (!conversations[current]?.loaded && !this.#loading.has(current)) {
      const requestId = this.#requestId('load');
      if (this.#transport.send({ t: 'conversation.load', requestId, conversation: current })) {
        this.#loading.set(current, requestId);
        this.#setFailedLoad(current, undefined);
      }
    }
    this.#markRead();
  }

  /**
   * Where a topic link or a notice points: main, or a topic the list still has (archived ones too). A topic that is
   * gone says so with the failure toast instead of opening an empty page. False then.
   */
  openLinked(conversation: string): boolean {
    if (isMain(conversation)) {
      this.open(MAIN);
      return true;
    }
    if (!this.store.get().topics.some(topic => topic.id === conversation)) {
      this.fail(t('This side chat no longer exists.'));
      return false;
    }
    this.open(conversation);
    return true;
  }

  /**
   * A notice: popped up for NOTICE_MS of the page being in front, at most MAX_TOASTS at once, unless its
   * conversation is open and the page in front (the user sees it arrive). A tab in front tells the others it has it.
   * With the page in the background, also a desktop notification if the user turned them on, unless a tab in front
   * says within CROSS_TAB_MS that it has it; clicking it opens the conversation.
   */
  #notify(notice: AgentNotice) {
    const visible = this.#visibility.visible();
    const id = noticeId(notice);
    if (visible) this.#channel?.post(id);
    if (visible && sameConversation(this.store.get().current, notice.conversation)) return;
    const key = ++this.#toastKey;
    this.store.set(state => toastAdded(state, { key, notice }));
    const showing = new Set(this.store.get().toasts.map(toast => toast.key));
    for (const pushed of [...this.#toastTimers.keys(), ...this.#toastsWaiting])
      if (!showing.has(pushed)) this.dismissToast(pushed);
    if (visible) this.#startToastTimer(key);
    else this.#toastsWaiting.add(key);
    if (visible || !this.#desktop.allowed()) return;
    const show = () => this.#desktop.show(notice, () => this.openLinked(notice.conversation));
    if (!this.#channel) show();
    else
      setTimeout(() => {
        if (!this.#heard.has(id)) show();
      }, CROSS_TAB_MS);
  }

  #startToastTimer(key: number) {
    this.#toastsWaiting.delete(key);
    this.#toastTimers.set(
      key,
      setTimeout(() => this.dismissToast(key), NOTICE_MS),
    );
  }

  /** The page came to the front: the notices that came meanwhile start their time now. */
  #startWaitingToasts() {
    for (const key of [...this.#toastsWaiting]) this.#startToastTimer(key);
  }

  /** Another tab had a notice; the ones heard long ago are forgotten. */
  #hear(id: string) {
    const now = Date.now();
    for (const [old, at] of this.#heard) if (now - at > HEARD_MS) this.#heard.delete(old);
    this.#heard.set(id, now);
  }

  /** A notice closes: dismissed, opened, pushed out by a newer one, its conversation shown, or its time is up. */
  dismissToast(key: number) {
    clearTimeout(this.#toastTimers.get(key));
    this.#toastTimers.delete(key);
    this.#toastsWaiting.delete(key);
    this.store.set(state => toastDismissed(state, key));
  }

  /** The first topic list after welcome: the open topic is opened again, or main if it is gone. */
  #reopen() {
    this.store.set(state =>
      state.current === MAIN || state.current === NEW_TOPIC || state.topics.some(topic => topic.id === state.current)
        ? state
        : { ...state, current: MAIN },
    );
    this.#openCurrent();
  }

  /** A conversation's chat.reset came: it is loaded. */
  #loaded(conversation: string) {
    this.#loading.delete(conversation);
    this.#setFailedLoad(conversation, undefined);
  }

  /** An error answered a conversation.load: the topic is no longer loading, and opening it again retries. */
  #loadFailed(requestId: string | undefined, text: string) {
    for (const [conversation, loading] of this.#loading) {
      if (loading !== requestId) continue;
      this.#loading.delete(conversation);
      this.#setFailedLoad(conversation, text);
      return;
    }
  }

  #setFailedLoad(conversation: string, text: string | undefined) {
    this.store.set(state => {
      if (state.failedLoads[conversation] === text) return state;
      const { [conversation]: _gone, ...failedLoads } = state.failedLoads;
      return { ...state, failedLoads: text === undefined ? failedLoads : { ...failedLoads, [conversation]: text } };
    });
  }

  /** The open topic is read: whenever the list says it has something unread, while it is open and the page is in
   * front (coming back to the page counts). */
  #markRead() {
    if (!this.#visibility.visible()) return;
    const { current, topics } = this.store.get();
    if (topics.find(topic => topic.id === current)?.unread)
      this.#transport.send({ t: 'topic.markRead', conversation: current });
  }

  /**
   * The user's message in a conversation: while a turn runs the host steers it into that turn; stop (Stop and send)
   * ends the turn first. In NEW_TOPIC it creates the topic. files: uploads already in the Library, by reference (with
   * files or images the text may be empty). links: the URLs in the text whose card the user kept in the composer
   * (user-links.ts; a new topic's first message carries none). False when it cannot go (too long, too many images or files, offline, a
   * topic still being created).
   */
  send(
    conversation: string,
    text: string,
    images: readonly ComposerImage[] = [],
    stop = false,
    files: readonly ChatFile[] = [],
    links: readonly string[] = [],
  ): boolean {
    if (text.length > MAX_INPUT || images.length > MAX_IMAGES || files.length > MAX_FILES) return false;
    if (!text.trim() && images.length === 0 && files.length === 0) return false;
    if (conversation === NEW_TOPIC) return this.#createTopic(text, images, files);
    const requestId = this.#requestId('send');
    const sent = this.#transport.send({
      t: 'chat.send',
      text,
      ...(images.length ? { images: images.map(outgoing) } : {}),
      ...(files.length ? { files: [...files] } : {}),
      ...(stop ? { stop: true as const } : {}),
      ...(links.length ? { links: [...links] } : {}),
      ...(isMain(conversation) ? {} : { conversation }),
      requestId,
    });
    if (!sent) {
      this.fail(t('Message not sent'));
      return false;
    }
    this.#sends.set(requestId, { conversation, text });
    if (this.#sends.size > MAX_REMEMBERED) this.#sends.delete(this.#sends.keys().next().value!);
    return true;
  }

  /**
   * topic.create with the first message; topic.created opens the new topic if the page still shows the empty one. If
   * the host does not take it (an error, the link lost), the text and images go back to the empty topic's composer;
   * the failure toast says why, unless the host has not built what it carries (files).
   */
  #createTopic(text: string, images: readonly ComposerImage[], files: readonly ChatFile[]): boolean {
    const state = this.store.get();
    if (state.creatingTopic) return false;
    if (state.link !== 'open') {
      this.fail(t('Message not sent'));
      return false;
    }
    this.store.set(current => ({ ...current, creatingTopic: true }));
    const request = this.#transport.request({
      t: 'topic.create',
      text,
      ...(images.length ? { images: images.map(outgoing) } : {}),
      ...(files.length ? { files: [...files] } : {}),
    });
    request.then(
      answer => {
        if (answer.t !== 'topic.created') return;
        this.store.set(current => ({
          ...current,
          creatingTopic: false,
          current: current.current === NEW_TOPIC ? answer.conversation : current.current,
        }));
        this.#markRead();
      },
      (error: Error) => {
        this.store.set(current => ({ ...current, creatingTopic: false }));
        if (!(error instanceof HostError && error.code === UNAVAILABLE)) this.fail(hostErrorText(error.message));
        this.#putBack(
          NEW_TOPIC,
          text,
          images.map(image => ({ ...outgoing(image), thumb: image.thumb ?? image.data })),
        );
      },
    );
    return true;
  }

  #requestId(kind: string) {
    return `${kind}-${++this.#nextRequest}`;
  }

  /** The host showed a user message in the conversation: the oldest one sent there can no longer be refused. */
  #shown(conversation: string) {
    for (const [requestId, sent] of this.#sends) {
      if (sent.conversation !== conversation) continue;
      this.#sends.delete(requestId);
      return;
    }
  }

  #refused(requestId: string | undefined) {
    const sent = requestId === undefined ? undefined : this.#sends.get(requestId);
    if (!sent) return;
    this.#sends.delete(requestId!);
    this.#putBack(sent.conversation, sent.text);
  }

  /** A refused message goes back to the composer it was typed in, above anything typed since. */
  #putBack(conversation: string, text: string, images: readonly PreparedImage[] = []) {
    const composer = this.#unsent.get(conversation);
    if (composer) {
      composer(text, images);
      return;
    }
    this.#drafts.set(conversation, mergeDraft(text, this.#drafts.get(conversation) ?? ''));
    if (images.length)
      this.setDraftImages(conversation, [...images, ...this.draftImages(conversation)].slice(0, MAX_IMAGES));
  }

  /** A conversation's composer hears here about a message the host refused, to put it back in the field. */
  onUnsent(conversation: string, listener: Unsent): () => void {
    this.#unsent.set(conversation, listener);
    return () => {
      if (this.#unsent.get(conversation) === listener) this.#unsent.delete(conversation);
    };
  }

  /** The draft a conversation's composer left (or a refused message put back while it was not shown). */
  draft(conversation: string): string {
    return this.#drafts.get(conversation) ?? '';
  }

  setDraft(conversation: string, text: string) {
    if (text) this.#drafts.set(conversation, text);
    else this.#drafts.delete(conversation);
  }

  /** The images a conversation's composer left attached (or a refused new topic's, put back while it was not shown). */
  draftImages(conversation: string): readonly PreparedImage[] {
    return this.#draftImages.get(conversation) ?? [];
  }

  setDraftImages(conversation: string, images: readonly PreparedImage[]) {
    if (images.length) this.#draftImages.set(conversation, images);
    else this.#draftImages.delete(conversation);
  }

  interrupt(conversation: string) {
    this.#transport.send({ t: 'chat.interrupt', ...(isMain(conversation) ? {} : { conversation }) });
  }

  /** Rename (a title of at most MAX_TITLE), pin or archive a topic; chat.topics shows the result. */
  updateTopic(conversation: string, change: TopicChange): boolean {
    const patch = { ...change };
    if (patch.title !== undefined) {
      patch.title = cleanTitle(patch.title);
      if (!patch.title) return false;
    }
    return this.#act({ t: 'topic.update', requestId: this.#requestId('topic'), conversation, ...patch });
  }

  /** Delete a topic and its history (the user has confirmed). */
  deleteTopic(conversation: string): boolean {
    return this.#act({ t: 'topic.delete', requestId: this.#requestId('topic'), conversation });
  }

  /**
   * Pause, resume, cancel or run a scheduled reminder or task now. The new list (schedules) shows the result; a refusal
   * comes back as an error with the requestId, shown as the failure toast like any action's.
   */
  /** Pause, resume or run the morning review now; the host's `heartbeat` shows the result. */
  heartbeatAction(action: HeartbeatAction): boolean {
    return this.#act({ t: 'heartbeat.action', requestId: this.#requestId('heartbeat'), action });
  }

  scheduleAction(scheduleId: string, action: ScheduleAction): boolean {
    return this.#act({ t: 'schedule.action', requestId: this.#requestId('schedule'), scheduleId, action });
  }

  #act(message: ClientMessage): boolean {
    if (this.#transport.send(message)) return true;
    this.fail(t('Not connected'));
    return false;
  }

  takeover() {
    this.#act({ t: 'browser.takeover' });
  }

  release() {
    this.#act({ t: 'browser.release' });
  }

  /** Answers the page's JavaScript dialog: OK or Cancel. The host takes it only while the user holds the browser. */
  answerDialog(accept: boolean) {
    this.#act({ t: 'browser.dialog', accept });
  }

  /** The page of history before the oldest item shown; one request at a time. A failed page leaves more set. */
  async loadOlder(conversation: string) {
    const chat = this.store.get().conversations[conversation];
    const before = chat?.items[0]?.id;
    if (!chat?.more || chat.loadingOlder || !before || this.store.get().link !== 'open') return;
    this.#setChat(conversation, current => ({ ...current, loadingOlder: true }));
    let answer: Extract<ServerMessage, { t: 'chat.older' }> | undefined;
    try {
      const reply = await this.#transport.request({
        t: 'conversation.older',
        before,
        ...(isMain(conversation) ? {} : { conversation }),
      });
      if (reply.t === 'chat.older') answer = reply;
    } catch {
      /* scrolling up again retries */
    }
    this.#setChat(conversation, current => olderArrived(current, before, answer));
  }

  /**
   * A link card's Open Graph preview, read by the host (link.preview). One request per URL however many cards ask; a
   * busy host (two reads at once per page) is asked once more after half a second; a failure is not kept, so a later
   * card asks again (the host remembers failures for a few minutes itself).
   */
  previewLink(url: string): Promise<LinkPreview> {
    const kept = this.#previews.get(url);
    if (kept) return kept;
    const read = async (retry: boolean): Promise<LinkPreview> => {
      const answer = await this.#transport.request({ t: 'link.preview', url });
      if (answer.t === 'link.result' && answer.preview) return answer.preview;
      const error = answer.t === 'link.result' ? answer.error : undefined;
      if (retry && error?.code === 'busy') {
        await new Promise(resolve => setTimeout(resolve, PREVIEW_RETRY_MS));
        return read(false);
      }
      throw new Error(error?.message || t('Preview unavailable'));
    };
    const preview = read(true);
    this.#previews.set(url, preview);
    preview.catch(() => {
      if (this.#previews.get(url) === preview) this.#previews.delete(url);
    });
    return preview;
  }

  #setChat(conversation: string, update: Parameters<typeof updateConversation>[2]) {
    this.store.set(state => {
      const conversations = updateConversation(state.conversations, conversation, update);
      return conversations === state.conversations ? state : { ...state, conversations };
    });
  }

  /** The one way to say an action the user just took failed: a toast for FAIL_MS that replaces any toast shown. */
  fail(text: string) {
    clearTimeout(this.#failTimer);
    this.store.set(state => ({ ...state, failure: { text, key: this.#failKey++ } }));
    this.#failTimer = setTimeout(() => this.dismissFailure(), FAIL_MS);
  }

  dismissFailure() {
    clearTimeout(this.#failTimer);
    this.store.set(state => (state.failure ? { ...state, failure: null } : state));
  }
}

/**
 * The host's refusals are fixed English sentences; the ones the page knows are shown in its language, any other as the
 * host wrote it. Read when shown, so the page's language applies.
 */
const hostErrors: Record<string, () => string> = {
  'It is already running.': () => t('It is already running.'),
  'It cannot run right now; try again in a moment.': () => t('It cannot run right now; try again in a moment.'),
  'No model is set up.': () => t('No model is set up.'),
  'This schedule no longer exists.': () => t('This schedule no longer exists.'),
  'This schedule has ended.': () => t('This schedule has ended.'),
  'Schedules are not available yet.': () => t('Schedules are not available yet.'),
};
export const hostErrorText = (text: string) => (Object.hasOwn(hostErrors, text) ? hostErrors[text]!() : text);

/** An image as the host takes it (its tile's picture stays here). */
const outgoing = ({ data, name }: ComposerImage): OutgoingImage => ({ data, ...(name ? { name } : {}) });

/** A refused message above what was typed since (one with files only had no words: what was typed stays as it is). */
export const mergeDraft = (text: string, typed: string) =>
  text && typed.trim() ? `${text}\n\n${typed}` : text || typed;
