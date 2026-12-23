// The browser as the console sees it: the tab on screen with its title and history, its frames, dialogs and the tab
// list, kept in step with the browser's CDP events. It reconnects whenever the browser goes away.
import { Cdp } from './cdp.ts';
import { BadMessage } from './console-input.ts';
import { NavigationWatch, shouldFollowPopup, TEXT_FOCUS_EXPRESSION } from './console-rules.ts';
import { TabRegistry } from './tabs.ts';
import type { TakeoverArbiter } from './takeover.ts';

type Json = Record<string, unknown>;
type TargetInfo = { targetId: string; type: string; url: string; title: string; openerId?: string };

export interface ViewedPage {
  targetId: string;
  sessionId: string;
  url: string;
  title: string;
}

/** What the view needs from the console around it. */
export interface ViewHooks {
  arbiter: TakeoverArbiter;
  /** Some client has the browser on screen and wants video frames. */
  watched(): boolean;
  /** A frame for the clients that watch (dropped for a client that falls behind). */
  sendFrame(frame: Json): void;
  /** The state the clients see changed. */
  changed(): void;
  log(text: string): void;
  /** The agent holds a lease: a popup is not followed then. */
  leaseActive(): boolean;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export class BrowserView {
  readonly cdp = new Cdp();
  readonly navigations = new NavigationWatch();
  readonly tabs = new TabRegistry();
  page: ViewedPage | undefined;
  connected = false;
  dialog: Json | undefined;
  lastFrame: Json | undefined;
  /** Back/forward availability of the viewed tab, for the page's toolbar. */
  history = { canGoBack: false, canGoForward: false };
  /** Typing goes to a text field, the page's or the address bar, while the user holds the browser (checkTextFocus). */
  textFocus = false;
  #screencasting = false;
  #frameSeq = 0;
  #titleCheckedAt = 0;
  #titleTimer: NodeJS.Timeout | undefined;
  readonly #hooks: ViewHooks;

  constructor(hooks: ViewHooks) {
    this.#hooks = hooks;
    this.cdp.onEvent = (method, params, sessionId) => {
      if (method.startsWith('Target.')) this.#targetEvent(method, params);
      else if (this.page && sessionId === this.page.sessionId) this.#pageEvent(this.page, method, params, sessionId);
    };
  }

  // Only while the user holds the browser. A page's dialog takes the focus from the page (it would read as the
  // address bar), and the phone answers it in an alert of its own: no keyboard then. The page runs no script until
  // the dialog is answered, so it is not asked.
  async checkTextFocus() {
    const asking = () => this.#hooks.arbiter.controller === 'user' && this.page !== undefined && !this.dialog;
    let focused = false;
    if (asking() && this.page) {
      const result = (await this.cdp
        .call('Runtime.evaluate', { expression: TEXT_FOCUS_EXPRESSION, returnByValue: true }, this.page.sessionId)
        .catch(() => undefined)) as { result?: { value?: unknown } } | undefined;
      focused = result?.result?.value === true && asking();
    }
    if (focused === this.textFocus) return;
    this.textFocus = focused;
    this.#hooks.changed();
  }

  async ensureScreencast() {
    const want = this.#hooks.watched() && this.page !== undefined;
    try {
      if (want && !this.#screencasting && this.page) {
        this.#screencasting = true;
        await this.cdp.call(
          'Page.startScreencast',
          { format: 'jpeg', quality: 70, maxWidth: 1280, maxHeight: 800, everyNthFrame: 1 },
          this.page.sessionId,
        );
      } else if (!want && this.#screencasting && this.page) {
        this.#screencasting = false;
        await this.cdp.call('Page.stopScreencast', {}, this.page.sessionId);
      }
    } catch {
      this.#screencasting = false;
    }
  }

  // Target.targetInfoChanged does not report later title changes, so read the title the browser
  // keeps for the current history entry (no script runs in the page).
  async refreshTitle() {
    const current = this.page;
    if (!current) return;
    this.#titleCheckedAt = Date.now();
    const navigation = (await this.cdp
      .call('Page.getNavigationHistory', {}, current.sessionId)
      .catch(() => undefined)) as { currentIndex: number; entries: { url: string; title: string }[] } | undefined;
    const entry = navigation?.entries[navigation.currentIndex];
    if (!navigation || !entry || this.page !== current) return;
    const flags = {
      canGoBack: navigation.currentIndex > 0,
      canGoForward: navigation.currentIndex < navigation.entries.length - 1,
    };
    if (
      entry.title === current.title &&
      entry.url === current.url &&
      flags.canGoBack === this.history.canGoBack &&
      flags.canGoForward === this.history.canGoForward
    )
      return;
    current.title = entry.title;
    current.url = entry.url;
    this.history = flags;
    this.#hooks.changed();
  }

  async attach(targetId: string, leaseEpoch?: number, expectedUrl?: string) {
    const { cdp } = this;
    const old = this.page;
    const { sessionId } = (await cdp.call('Target.attachToTarget', { targetId, flatten: true })) as {
      sessionId: string;
    };
    try {
      const { targetInfo } = (await cdp.call('Target.getTargetInfo', { targetId })) as {
        targetInfo: { url: string; title: string };
      };
      await cdp.call('Page.enable', {}, sessionId);
      await cdp.call('Page.setLifecycleEventsEnabled', { enabled: true }, sessionId);
      if (leaseEpoch !== undefined) this.#hooks.arbiter.assertLease(leaseEpoch);
      if (expectedUrl !== undefined && targetInfo.url !== expectedUrl) throw new BadMessage('stale tab');
      this.lastFrame = undefined;
      this.#screencasting = false;
      this.page = { targetId, sessionId, url: targetInfo.url, title: targetInfo.title };
      // Only the foreground tab of a windowed browser paints, and therefore produces frames.
      await cdp.call('Target.activateTarget', { targetId });
      if (old) await cdp.call('Target.detachFromTarget', { sessionId: old.sessionId }).catch(() => {});
      await this.ensureScreencast();
      this.#hooks.changed();
      void this.refreshTitle();
    } catch (error) {
      if (this.page?.sessionId !== sessionId) await cdp.call('Target.detachFromTarget', { sessionId }).catch(() => {});
      throw error;
    }
  }

  async #pickPage() {
    const { targetInfos } = (await this.cdp.call('Target.getTargets')) as { targetInfos: TargetInfo[] };
    // Tabs already open when the console (re)connects: nobody is known to have opened them for the user.
    for (const info of targetInfos) this.tabs.created(info, 'agent');
    const existing = targetInfos.find(info => info.type === 'page' && !info.url.startsWith('devtools://'));
    const targetId =
      existing?.targetId ??
      ((await this.cdp.call('Target.createTarget', { url: 'about:blank' })) as { targetId: string }).targetId;
    await this.attach(targetId);
  }

  /** An event of the viewed tab's session. */
  #pageEvent(page: ViewedPage, method: string, params: Json, sessionId: string | undefined) {
    // Main frame of the viewed tab only: an iframe's loader must not finish an agent navigation.
    if (method === 'Page.lifecycleEvent' && params.frameId === page.targetId)
      this.navigations.event(params.name, params.loaderId);
    if (method === 'Page.screencastFrame') {
      void this.cdp.call('Page.screencastFrameAck', { sessionId: params.sessionId }, sessionId).catch(() => {});
      const frame = { t: 'frame', seq: ++this.#frameSeq, data: params.data, meta: params.metadata, coreTs: Date.now() };
      this.lastFrame = frame;
      this.#hooks.sendFrame(frame);
      // At most every 500 ms, with a trailing check so a change in the last frame is not missed.
      if (Date.now() - this.#titleCheckedAt > 500) void this.refreshTitle();
      else
        this.#titleTimer ??= setTimeout(() => {
          this.#titleTimer = undefined;
          void this.refreshTitle();
        }, 500);
    } else if (['Page.loadEventFired', 'Page.domContentEventFired', 'Page.navigatedWithinDocument'].includes(method)) {
      void this.refreshTitle();
    } else if (method === 'Page.javascriptDialogOpening') {
      this.dialog = { type: params.type, message: params.message };
      this.textFocus = false;
      this.#hooks.changed();
    } else if (method === 'Page.javascriptDialogClosed') {
      this.dialog = undefined;
      this.#hooks.changed();
    }
  }

  /** A browser-level event: tabs appearing, changing and going away. */
  #targetEvent(method: string, params: Json) {
    const page = this.page;
    if (method === 'Target.targetInfoChanged') {
      const info = params.targetInfo as TargetInfo;
      const changed = this.tabs.changed(info);
      if (page && info.targetId === page.targetId) {
        page.url = info.url;
        page.title = info.title;
        this.#hooks.changed();
      } else if (changed) this.#hooks.changed();
    } else if (method === 'Target.targetCreated') {
      const info = params.targetInfo as TargetInfo;
      // Opened while the user holds control (their + button, or a link they opened): theirs, never auto-closed.
      if (this.tabs.created(info, this.#hooks.arbiter.controller === 'user' ? 'user' : 'agent')) this.#hooks.changed();
      // A link or window.open from the viewed tab: follow it so the user sees what the page opened.
      const leased = this.#hooks.leaseActive();
      if (shouldFollowPopup(info, page, leased)) void this.attach(info.targetId).catch(() => {});
      else if (leased && shouldFollowPopup(info, page, false)) {
        this.#hooks.log('New tab opened (agent retains control; no automatic switch)');
        this.#hooks.changed();
      }
    } else if (method === 'Target.targetDestroyed' || method === 'Target.detachedFromTarget') {
      const destroyed = method === 'Target.targetDestroyed';
      if (destroyed && this.tabs.destroyed(String(params.targetId)) && params.targetId !== page?.targetId)
        this.#hooks.changed();
      if (page && (destroyed ? params.targetId === page.targetId : params.sessionId === page.sessionId)) {
        this.page = undefined;
        this.#screencasting = false;
        void this.#pickPage().catch(() => {});
      }
    }
  }

  async loop() {
    for (;;) {
      try {
        const { closed } = await this.cdp.connect();
        this.connected = true;
        await this.cdp.call('Target.setDiscoverTargets', { discover: true });
        await this.#pickPage();
        this.#hooks.log('Browser connected');
        await closed;
        this.#hooks.log('Browser disconnected; retrying');
      } catch (error) {
        console.error(`browser: ${error instanceof Error ? error.message : String(error)}`);
      }
      this.connected = false;
      this.page = undefined;
      this.#screencasting = false;
      this.dialog = undefined;
      this.lastFrame = undefined;
      this.tabs.clear();
      this.history = { canGoBack: false, canGoForward: false };
      this.#hooks.changed();
      await sleep(1000);
    }
  }
}
