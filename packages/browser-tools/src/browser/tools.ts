// One browser session: the tools the runner offers, each call checked, scoped to its connection and ended early on
// request, the tab picked and its page checked before the action (actions.ts) runs, and reconnecting when the
// connection is lost.
import type { CDPSession, Dialog, Page } from 'playwright-core';
import type { Tool } from '../contracts.ts';
import { BrowserCallEnded, NeedsUser } from '../contracts.ts';
import { act } from './actions.ts';
import {
  callSignal,
  connected,
  connectionGone,
  connectionSignal,
  ended,
  reconnectedElement,
  unavailable,
  untilDisconnected,
} from './call-scope.ts';
import { type BrowserControl, BrowserControlError, LeaseBrowserControl } from './control.ts';
import { HandedBackChecks, SignInPageError } from './detection.ts';
import { type ElementIds, Elements } from './element-registry.ts';
import { BrowserElementError, BrowserToolError } from './elements.ts';
import { Tabs } from './tabs.ts';
import { argumentError, errorPage, type Name, normalizeArgs, schemas, url } from './tool-schemas.ts';

/** The task card's picture: about twice the card's width, small enough to keep one per step in the transcript. */
const THUMBNAIL_WIDTH = 640;
const THUMBNAIL_QUALITY = 60;
const THUMBNAIL_TIMEOUT_MS = 1500;
const THUMBNAIL_MAX_BASE64 = 300_000;
/** Tools that work on a sign-in page: they look, point or wait, but never type. Their result says it is one. */
const SIGN_IN_TOOLS: ReadonlySet<Name> = new Set(['screenshot', 'snapshot', 'read_page', 'wait', 'click', 'scroll']);
/** Tools that may change the tab's document: the document before them is held to tell. */
const CHANGES_PAGE: ReadonlySet<Name> = new Set(['navigate', 'click', 'type', 'key', 'scroll', 'login']);

export interface BrowserConnection {
  pages(): Page[];
  /** Opens a blank tab, for a navigate when no tab the tools may use is open (only Chromium's own pages, or none). */
  newPage?(): Promise<Page>;
  close(): Promise<void>;
  reconnect?(): Promise<void>;
  onDisconnected?(listener: () => void): void;
  isConnected?(): boolean;
  /** Each JavaScript dialog a page opens (alert, confirm, prompt, beforeunload). With a listener Playwright no longer
   * dismisses it by itself: the session decides (BrowserSession). */
  onDialog?(listener: (dialog: Dialog) => void): void;
}

/** Playwright's own answer to a dialog nobody handles: leave the page (beforeunload), else Cancel. */
const settle = (dialog: Dialog) =>
  (dialog.type() === 'beforeunload' ? dialog.accept() : dialog.dismiss()).catch(() => {});

/** Same scheme, host and port. The url argument scopes a call by hostname, so an older URL of the
 * same site (after pushState/replaceState) names the same destination as the tab's current one. */
function sameOrigin(a: string, b: string): boolean {
  try {
    const origin = new URL(a).origin;
    return origin !== 'null' && origin === new URL(b).origin;
  } catch {
    return false;
  }
}

export class BrowserSession {
  #tools: Tool[];
  #tabs: Tabs;
  #elements: Elements;
  #needsUser: NeedsUser | undefined;
  #closed = false;
  #reconnecting: Promise<void> | undefined;
  /** Element ids issued before the last lost connection: they name nothing now. */
  #invalidThrough = 0;
  /** Inside the agent's action (under its console lease): a dialog that opens then is answered as Playwright does. */
  #acting = 0;
  /** Dialogs that opened outside the agent's actions, left for the user: the console shows them to the pages, which
   * answer them while the user holds the browser. The agent's next action answers any still open. */
  readonly #waiting = new Set<Dialog>();
  readonly #connection: BrowserConnection;
  readonly #elementIds: ElementIds;

  constructor(
    connection: BrowserConnection,
    control: BrowserControl = new LeaseBrowserControl(),
    elementIds: ElementIds = { issued: 0 },
    handedBack: HandedBackChecks = new HandedBackChecks(),
  ) {
    this.#connection = connection;
    this.#elementIds = elementIds;
    this.#tabs = new Tabs(connection, control, handedBack, () => this.#elements.clear());
    this.#elements = new Elements(this.#tabs, elementIds);
    connection.onDisconnected?.(() => this.#disconnect());
    connection.onDialog?.(dialog => {
      if (this.#acting) void settle(dialog);
      else this.#waiting.add(dialog);
    });
    this.#tools = (Object.keys(schemas) as Name[]).map(name => ({
      name: `browser.${name}`,
      execute: (args, context) => this.#call(name, args, context?.signal),
    }));
  }

  tools(): Tool[] {
    return this.#tools.slice();
  }

  async #call(name: Name, args: Record<string, unknown>, ending: AbortSignal | undefined): Promise<unknown[]> {
    const parsed = schemas[name].safeParse(normalizeArgs(args));
    if (!parsed.success) throw argumentError(name, parsed.error);
    this.assertAvailable();
    if (this.#closed) throw new Error('Browser connection closed');
    if (ending?.aborted) throw new BrowserCallEnded();
    let signal: AbortSignal | undefined;
    // A console failure is not latched: every call takes a fresh console lease, and the
    // console enforces takeover and the lease epoch on each of them.
    try {
      return await callSignal.run(ending, async () => {
        await ended(this.#reconnect());
        if (ending?.aborted) throw new BrowserCallEnded();
        const element = (parsed.data as Record<string, unknown>).element;
        if (typeof element === 'string' && Number(element.slice(1)) <= this.#invalidThrough) throw reconnectedElement();
        signal = this.#tabs.connectionState.signal;
        const active = signal;
        return this.#tabs.control.run(async () => {
          this.#acting++;
          try {
            const waiting = [...this.#waiting];
            this.#waiting.clear();
            await Promise.all(waiting.map(settle));
            return await connectionSignal.run(active, () => {
              connected();
              return untilDisconnected(this.#execute(name, parsed.data), active);
            });
          } finally {
            this.#acting--;
          }
        });
      });
    } catch (error) {
      if (error instanceof NeedsUser) this.#needsUser = error;
      if (connectionGone(error)) {
        if (!signal || signal === this.#tabs.connectionState.signal) this.#disconnect();
        throw unavailable();
      }
      if (error instanceof BrowserControlError) this.#elements.clear();
      throw error;
    }
  }

  #disconnect(): void {
    if (this.#tabs.connectionState.signal.aborted) return;
    this.#tabs.connectionState.abort();
    this.#invalidThrough = this.#elementIds.issued;
    this.#elements.clear();
    this.#tabs.reset();
  }

  async #reconnect(): Promise<void> {
    if (this.#connection.isConnected?.() === false) this.#disconnect();
    if (!this.#tabs.connectionState.signal.aborted) return;
    if (!this.#connection.reconnect || this.#closed) throw unavailable();
    this.#reconnecting ??= (async () => {
      await this.#connection.reconnect!();
      if (this.#closed || this.#connection.isConnected?.() === false) throw unavailable();
      this.#tabs.connectionState = new AbortController();
    })().finally(() => {
      this.#reconnecting = undefined;
    });
    await this.#reconnecting;
  }

  /** Latched NeedsUser signal. The trusted caller MUST inspect this after each tool call
   * and record needsUser before stopping. No exception text goes to models.
   */
  get needsUser(): NeedsUser | undefined {
    return this.#needsUser;
  }

  /** Trusted runner metadata for a call ended early: where the tab is now.
   * Never waits long: the ended call may still be finishing its last step. */
  async trustedEndedEarly(): Promise<unknown[]> {
    const page = this.#tabs.page(this.#tabs.pages());
    const at = page?.url() ?? '';
    if (!page || !url.safeParse(at).success) return this.#tabs.output({ endedEarly: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const title = await Promise.race([
      page.title().catch(() => ''),
      new Promise<string>(resolve => {
        timer = setTimeout(() => resolve(''), 500);
      }),
    ]).finally(() => clearTimeout(timer));
    return this.#tabs.output({ endedEarly: true, url: at, ...(title ? { title: title.slice(0, 1024) } : {}) });
  }

  /** Trusted runner metadata after a call: a small JPEG of the tab for the chat's task card, never given to the
   * model. Best effort and quick: undefined when there is no web page or it does not answer in time.
   *
   * One screencast frame, which Chromium scales down as it composites. Not Page.captureScreenshot with a clip scale:
   * that resizes the visible page for a frame or two, so the user watching the browser saw it shrink after every
   * step (measured 2026-12-07 on the box's VNC: a clip at scale 0.45 changed 10% of the screen, a screencast none). */
  async trustedThumbnail(): Promise<string | undefined> {
    const page = this.#tabs.page(this.#tabs.pages());
    if (!page || !url.safeParse(page.url()).success) return;
    let cdp: CDPSession | undefined;
    let over = false;
    const work = (async () => {
      const session = await page.context().newCDPSession(page);
      cdp = session;
      // Timed out while the session opened: the finally below has already run.
      if (over) {
        void session.detach().catch(() => {});
        throw new Error('thumbnail timed out');
      }
      const frame = new Promise<string>(resolve => session.once('Page.screencastFrame', event => resolve(event.data)));
      await session.send('Page.startScreencast', {
        format: 'jpeg',
        quality: THUMBNAIL_QUALITY,
        maxWidth: THUMBNAIL_WIDTH,
        // The width decides: a page is never this tall for its width.
        maxHeight: THUMBNAIL_WIDTH * 4,
        everyNthFrame: 1,
      });
      return await frame;
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const data = await Promise.race([
      work.catch(() => undefined),
      new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), THUMBNAIL_TIMEOUT_MS);
      }),
    ]).finally(() => {
      over = true;
      clearTimeout(timer);
      // Detaching ends the screencast too, also when no frame came in time.
      void cdp?.detach().catch(() => {});
    });
    return data && data.length <= THUMBNAIL_MAX_BASE64 ? data : undefined;
  }

  assertAvailable(): void {
    if (this.#needsUser) throw this.#needsUser;
  }

  /** Trusted dispatcher metadata, never a model capability or a grant. */
  get currentUrl(): string {
    return this.#tabs.page(this.#tabs.pages())?.url() ?? '';
  }

  /** Only the trusted console handback handler may clear this latch after user intervention. */
  resumeAfterUser(): void {
    this.#needsUser = undefined;
    this.#elements.clear();
  }

  async close(): Promise<void> {
    if (!this.#closed) {
      this.#closed = true;
      this.#disconnect();
      await this.#connection.close();
    }
  }

  async #execute(name: Name, args: Record<string, unknown>): Promise<unknown[]> {
    const tabs = this.#tabs;
    tabs.signInSeen = undefined;
    try {
      const result = await this.#executeOnce(name, args);
      const host = tabs.signInSeen;
      // A screenshot shows the page itself (one image item); other results carry the next step.
      if (host === undefined || name === 'screenshot' || result.length !== 1) return result;
      const value = result[0];
      if (!value || typeof value !== 'object' || Array.isArray(value)) return result;
      return [{ ...value, signInPage: true, hint: new SignInPageError(host || undefined).message }];
    } finally {
      tabs.onSignIn = false;
      tabs.signInSeen = undefined;
    }
  }

  async #executeOnce(name: Name, args: Record<string, unknown>): Promise<unknown[]> {
    const tabs = this.#tabs;
    if (name === 'login' && !tabs.signingIn) {
      tabs.signingIn = true;
      try {
        return await this.#executeOnce(name, args);
      } finally {
        tabs.signingIn = false;
      }
    }
    const leaving = name === 'navigate' || name === 'back';
    let pages = tabs.pages(leaving);
    // No tab the tools may use (2026-12-02: only Chromium's New Tab page was open): navigate opens one rather than
    // asking the user to.
    if (name === 'navigate' && !pages.length && this.#connection.newPage) {
      await this.#connection.newPage();
      pages = tabs.pages(leaving);
    }
    if (name === 'tab_list') return this.#tabList(pages);
    const page = name === 'tab_switch' ? pages.find(p => tabs.ids.get(p) === args.tabId) : tabs.page(pages);
    if (!page)
      throw new BrowserToolError(
        tabs.pages(true).some(p => p.url() === errorPage)
          ? 'No existing browser tab with an HTTP(S) page: the tab shows a browser error page; use browser_navigate or browser_back'
          : 'No existing browser tab with a web page; browser_navigate opens one',
      );
    if (
      name !== 'navigate' &&
      !(name === 'back' && page.url() === errorPage) &&
      !sameOrigin(page.url(), String(args.url))
    ) {
      if (args.element) throw new BrowserElementError('navigated', String(args.element));
      throw new BrowserToolError('The tab is now on another site; use its current URL (browser_tab_list shows it)');
    }
    // Leaving does not interact with the current document. Check the destination
    // below instead, so handback on an unresolved login/challenge can recover.
    if (!leaving && name !== 'tab_switch' && page.url() !== 'about:blank') {
      // Looking at a sign-in page, clicking (a "password" tab, say) and scrolling are allowed; typing is not, so the
      // model never types into the form itself.
      tabs.onSignIn = SIGN_IN_TOOLS.has(name);
      await tabs.evidence(page);
    }
    if (leaving || name === 'tab_switch') this.#elements.clear();
    connected();
    tabs.selected = page;
    const before =
      CHANGES_PAGE.has(name) && url.safeParse(page.url()).success ? await tabs.heldDocument(page) : undefined;
    return act(tabs, this.#elements, name, args, page, before);
  }

  async #tabList(pages: Page[]): Promise<unknown[]> {
    const visible = pages.filter(p => p.url() !== 'about:blank');
    const tabs = await Promise.all(
      visible.slice(0, 32).map(async page => ({
        tabId: this.#tabs.ids.get(page),
        url: page.url(),
        title: (await page.title()).slice(0, 1024),
      })),
    );
    return this.#tabs.output({ tabs, hiddenTabs: pages.length - visible.length });
  }
}
