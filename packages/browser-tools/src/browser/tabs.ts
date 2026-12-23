// The tabs a session works on, and the primitives every action uses: which tab is selected, the documents and
// navigations seen in each, reading the page's evidence, sending input, and waiting for a page to settle.
import type { JSHandle, Page } from 'playwright-core';
import { BrowserCallEnded, NeedsUser } from '../contracts.ts';
import {
  callSignal,
  connected,
  connectionGone,
  connectionSignal,
  documentGone,
  ended,
  release,
  transportGone,
  unavailable,
} from './call-scope.ts';
import type { BrowserControl } from './control.ts';
import {
  detectNeedsUser,
  errorPageError,
  type HandedBackChecks,
  httpError,
  type PageEvidence,
  SignInPageError,
} from './detection.ts';
import { BrowserToolError, currentDocumentHelper, isCurrentDocumentHelper } from './elements.ts';
import { pageEvidenceHelper } from './page-helpers.ts';
import { errorPage, url } from './tool-schemas.ts';
import type { BrowserConnection } from './tools.ts';

/** Evidence of a document that could not be read: URL and HTTP status still identify a sign-in, challenge or block. */
const UNREADABLE = { title: '', text: '', password: false, challenge: false };

export class Tabs {
  /** The tab the last call worked on. */
  selected: Page | undefined;
  readonly ids = new Map<Page, string>();
  /** Latest main-frame navigation per tab: its URL, then the HTTP status or Chromium's net::ERR code. */
  readonly navigations = new Map<Page, { url: string; status?: number; error?: string }>();
  cursor: [number, number] = [0, 0];
  /** Aborted when the connection is lost; a reconnect replaces it. */
  connectionState = new AbortController();
  /** browser.login is running: a sign-in page is what it works on, not a failure. */
  signingIn = false;
  /** The running tool may act on a sign-in page (SIGN_IN_TOOLS); signInSeen is the site's host once it met one. */
  onSignIn = false;
  signInSeen: string | undefined;
  /** Main-frame framenavigated events per tab: new documents and in-page URL changes alike. */
  readonly #frameEvents = new Map<Page, number>();
  readonly #documents = new Map<Page, { handle: JSHandle<Document>; events: number }>();
  readonly #connection: Pick<BrowserConnection, 'pages' | 'isConnected'>;
  readonly #handedBack: HandedBackChecks;
  /** The tab left its document: element ids of the old one no longer apply. */
  readonly #onNewDocument: () => void;
  readonly control: BrowserControl;

  constructor(
    connection: Pick<BrowserConnection, 'pages' | 'isConnected'>,
    control: BrowserControl,
    handedBack: HandedBackChecks,
    onNewDocument: () => void,
  ) {
    this.#connection = connection;
    this.control = control;
    this.#handedBack = handedBack;
    this.#onNewDocument = onNewDocument;
  }

  /** The connection was lost: nothing held for it stays. */
  reset(): void {
    for (const { handle } of this.#documents.values()) release(handle);
    this.#documents.clear();
    this.#frameEvents.clear();
    this.navigations.clear();
    this.ids.clear();
    this.selected = undefined;
    this.cursor = [0, 0];
  }

  // Target-closed evidence also occurs during navigation. Preserve document recovery while CDP is alive.
  lost(error: unknown): boolean {
    return (
      transportGone(error) ||
      this.connectionState.signal.aborted ||
      (connectionGone(error) && this.#connection.isConnected?.() === false)
    );
  }

  pages(includeError = false): Page[] {
    if (this.connectionState.signal.aborted) return [];
    const pages = this.#connection
      .pages()
      .filter(
        page =>
          !page.isClosed() &&
          (page.url() === 'about:blank' ||
            url.safeParse(page.url()).success ||
            (includeError && page.url() === errorPage)),
      );
    for (const page of pages) if (!this.ids.has(page)) this.#watch(page);
    return pages;
  }

  #watch(page: Page): void {
    this.ids.set(page, `tab-${this.ids.size + 1}`);
    page.on('framenavigated', frame => {
      if (this.ids.has(page) && frame === page.mainFrame())
        this.#frameEvents.set(page, (this.#frameEvents.get(page) ?? 0) + 1);
    });
    const main = (request: { isNavigationRequest(): boolean; frame(): unknown }) =>
      this.ids.has(page) && request.isNavigationRequest() && request.frame() === page.mainFrame();
    page.on('request', request => {
      if (main(request)) this.navigations.set(page, { url: request.url() });
    });
    page.on('requestfailed', request => {
      const error = request.failure()?.errorText;
      if (main(request)) this.navigations.set(page, { url: request.url(), ...(error ? { error } : {}) });
    });
    page.on('response', response => {
      if (this.ids.has(page) && response.request().isNavigationRequest() && response.frame() === page.mainFrame()) {
        this.navigations.set(page, { url: response.url(), status: response.status() });
      }
    });
    // Never expose a download object, path, save operation, or chooser to the agent.
    page.on('download', download => {
      void download.cancel().catch(() => {});
    });
  }

  page(pages: Page[]): Page | undefined {
    return this.selected && pages.includes(this.selected)
      ? this.selected
      : (pages.find(page => page.url() === this.control.consoleUrl) ??
          pages.find(page => page.url() === errorPage) ??
          pages[0]);
  }

  output(value: unknown, navigation?: { navigated?: true; navigating?: true }): unknown[] {
    connected();
    if (navigation) value = { ...(value as Record<string, unknown>), ...navigation };
    return [value];
  }

  async evidence(page: Page): Promise<PageEvidence> {
    // Never read a non-HTTP(S) document; the model can still navigate or go back.
    if (!url.safeParse(page.url()).success)
      throw page.url() === errorPage
        ? errorPageError(this.navigations.get(page))
        : new BrowserToolError('The tab is not on an HTTP(S) page; use browser_navigate to open an HTTP(S) URL');
    // Read through the document handle, so the evidence comes from that document (a replaced one fails),
    // and confirm it is still the tab's document if any main-frame navigation happened meanwhile.
    const events = this.#frameEvents.get(page);
    const held = await this.document(page);
    const evidence = await held.evaluate(pageEvidenceHelper);
    if (this.#frameEvents.get(page) !== events && !(await this.isCurrent(held)))
      throw new Error('Page document changed while collecting evidence');
    return this.checkEvidence(page, evidence);
  }

  checkEvidence(page: Page, evidence: Omit<PageEvidence, 'url' | 'status'>): PageEvidence {
    const status = this.navigations.get(page);
    const result: PageEvidence = {
      ...evidence,
      url: page.url(),
      ...(status?.url === page.url() && status.status ? { status: status.status } : {}),
    };
    const needs = detectNeedsUser(result);
    // A sign-in page fails the call and the model is told to ask the user to sign in; a CAPTCHA or block needs the user.
    if (needs?.reason === 'login_required') {
      if (!this.signingIn && !this.onSignIn) throw new SignInPageError(needs.detail.host);
      if (this.onSignIn) this.signInSeen = needs.detail.host ?? '';
    } else if (needs && !this.#handedBack.has(needs)) throw needs;
    const failed = httpError(result);
    if (failed) throw failed;
    return result;
  }

  /** The tab's current document, for telling a new document from an in-page URL change. Cached: a new
   * document always fires a main-frame framenavigated, so the handle is re-checked only after one. */
  async document(page: Page): Promise<JSHandle<Document>> {
    connected();
    const events = this.#frameEvents.get(page) ?? 0;
    const cached = this.#documents.get(page);
    if (cached && (cached.events === events || (await this.isCurrent(cached.handle)))) {
      cached.events = events;
      return cached.handle;
    }
    if (cached) {
      release(cached.handle);
      this.#documents.delete(page);
    }
    const handle = await page.evaluateHandle(currentDocumentHelper);
    if (connectionSignal.getStore()?.aborted) {
      release(handle);
      throw unavailable();
    }
    this.#documents.set(page, { handle, events });
    return handle;
  }

  /** The tab's document, or undefined when it cannot be read now (a lost connection still throws). */
  heldDocument(page: Page): Promise<JSHandle<Document> | undefined> {
    return this.document(page).catch(error => {
      if (this.lost(error)) throw error;
      return undefined;
    });
  }

  async isCurrent(held: JSHandle<Document>): Promise<boolean> {
    // A handle of a document that was replaced fails: its execution context is gone.
    connected();
    try {
      const current = await held.evaluate(isCurrentDocumentHelper);
      connected();
      return current;
    } catch (error) {
      if (this.lost(error) || connectionSignal.getStore()?.aborted) throw error;
      return false;
    }
  }

  async afterInput(page: Page, source: string, before: JSHandle<Document> | undefined): Promise<unknown[]> {
    const changed = async () => (before ? !(await this.isCurrent(before)) : page.url() !== source);
    let navigated = false;
    let evidence: PageEvidence | undefined;
    try {
      evidence = await this.evidence(page);
    } catch (error) {
      // Only evidence failures after a completed input are recoverable. Never
      // replay input, suppress a NeedsUser signal, or hide unrelated errors.
      if (error instanceof NeedsUser || this.lost(error) || connectionSignal.getStore()?.aborted) throw error;
      if (!documentGone(error) && !(await changed())) throw error;
      navigated = true;
      try {
        await ended(page.waitForLoadState('domcontentloaded', { timeout: 5_000 }));
      } catch (error) {
        if (error instanceof NeedsUser || error instanceof BrowserCallEnded) throw error;
      }
      // A load-state timeout need not mean evidence is unavailable. Try once,
      // then acknowledge the input even if the next document is still unreadable.
      try {
        evidence = await this.evidence(page);
      } catch (error) {
        if (error instanceof NeedsUser || error instanceof BrowserToolError || this.lost(error)) throw error;
      }
    }
    // URL and HTTP status can still identify a login/challenge/block when the
    // document itself is unreadable. Do not treat those known signals as success.
    if (!evidence) this.checkEvidence(page, UNREADABLE);
    navigated ||= await changed();
    if (navigated) this.#onNewDocument();
    const destination = evidence?.url ?? page.url();
    return this.output(evidence ? { url: destination, title: evidence.title } : { url: destination }, {
      ...(navigated ? { navigated: true } : {}),
      ...(!evidence ? { navigating: true } : {}),
    });
  }

  /** After navigate/back/tab_switch/wait. A page can replace its document right after
   * DOMContentLoaded (script redirects): wait for the next one and read once more. */
  async settled(page: Page): Promise<unknown[]> {
    let evidence: PageEvidence | undefined;
    try {
      evidence = await this.evidence(page);
    } catch (error) {
      if (this.lost(error) || connectionSignal.getStore()?.aborted) throw error;
      if (!documentGone(error)) throw error;
      await this.loaded(page, 5_000);
      try {
        evidence = await this.evidence(page);
      } catch (error) {
        if (this.lost(error) || !documentGone(error)) throw error;
      }
    }
    if (!evidence) this.checkEvidence(page, UNREADABLE);
    const destination = evidence?.url ?? page.url();
    return this.output(
      evidence ? { url: destination, title: evidence.title } : { url: destination },
      evidence ? undefined : { navigating: true },
    );
  }

  /** Best effort, like other browser agents: a slow DOMContentLoaded shows in the next read, not as a failure. */
  async loaded(page: Page, timeout: number): Promise<boolean> {
    try {
      await ended(page.waitForLoadState('domcontentloaded', { timeout }));
      return true;
    } catch (error) {
      if (error instanceof NeedsUser || error instanceof BrowserCallEnded || this.lost(error)) throw error;
      return false;
    }
  }

  async move(page: Page, coordinate: [number, number]): Promise<void> {
    // Viewport bounds come from screenshot's CSS pixel dimensions. No display scaling.
    const viewport = page.viewportSize();
    if (viewport && (coordinate[0] >= viewport.width || coordinate[1] >= viewport.height))
      throw new BrowserToolError('Coordinate outside viewport');
    await this.input(page, { kind: 'mouse', type: 'mouseMoved', x: coordinate[0], y: coordinate[1] }, () =>
      page.mouse.move(...coordinate),
    );
    connected();
    this.cursor = coordinate;
  }

  async input(page: Page, command: Record<string, unknown>, fallback: () => Promise<unknown>) {
    connected();
    // A call ended early sends no further input, except releasing a button or key it already pressed.
    const release =
      (command.kind === 'mouse' && command.type === 'mouseReleased') ||
      (command.kind === 'key' && command.type === 'keyUp');
    if (callSignal.getStore()?.aborted && !release) throw new BrowserCallEnded();
    if (this.control.action) await this.control.action(page.url(), command);
    else await fallback();
  }

  async mouse(page: Page, type: 'mousePressed' | 'mouseReleased', button: string, count = 1) {
    await this.input(
      page,
      {
        kind: 'mouse',
        type,
        button,
        x: this.cursor[0],
        y: this.cursor[1],
        buttons: type === 'mousePressed' ? (button === 'left' ? 1 : button === 'right' ? 2 : 4) : 0,
        clickCount: count,
      },
      () =>
        type === 'mousePressed'
          ? page.mouse.down({ button: button as 'left', clickCount: count })
          : page.mouse.up({ button: button as 'left', clickCount: count }),
    );
  }

  async press(page: Page, key: string) {
    if (!this.control.action) {
      await page.keyboard.press(key);
      return;
    }
    await this.input(page, { kind: 'key', type: 'keyDown', key }, async () => {});
    await this.input(page, { kind: 'key', type: 'keyUp', key }, async () => {});
  }
}
