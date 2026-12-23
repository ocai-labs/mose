// Decisions the console makes that need no browser: which popups to follow, which page an agent action may act on,
// when an agent navigation is done, and when an agent lease may start. Kept apart so tests run them directly.
import { NotInControl, type TakeoverArbiter } from './takeover.ts';

type Json = Record<string, unknown>;

export function shouldFollowPopup(
  info: { type: string; openerId?: string },
  page: { targetId: string } | undefined,
  leaseActive: boolean,
): boolean {
  return !leaseActive && info.type === 'page' && page !== undefined && info.openerId === page.targetId;
}

export function leasePageUrlMatches(kind: unknown, requested: unknown, actual: string | undefined): actual is string {
  // Error documents can report chrome-error:// while history retains the failed
  // HTTP URL. Leaving via navigate/back needs no access to that document. Input requires
  // the same HTTP(S) origin: pages change their URL in place (pushState/replaceState), even
  // between a mouse press and its release, while the site the input goes to stays the same.
  // Lease/target checks stay intact.
  if (!actual) return false;
  if (kind === 'tab_switch' || kind === 'navigate' || kind === 'back') return true;
  try {
    const want = new URL(String(requested)),
      have = new URL(actual);
    return ['http:', 'https:'].includes(have.protocol) && want.origin === have.origin;
  } catch {
    return false;
  }
}

/** When an agent navigation is done: the main frame reached DOMContentLoaded for the loader
 * Page.navigate started, or for a loader that started after it (a script or meta redirect commits
 * a new loader, so the first one never reaches DOMContentLoaded). */
export class NavigationWatch {
  #seq = 0;
  #started = new Map<string, number>();
  #loaded = new Set<string>();
  /** Page.lifecycleEvent of the watched main frame. */
  event(name: unknown, loaderId: unknown) {
    if (typeof loaderId !== 'string') return;
    if (name === 'init' && !this.#started.has(loaderId)) this.#started.set(loaderId, ++this.#seq);
    if (name === 'DOMContentLoaded') this.#loaded.add(loaderId);
    for (const map of [this.#started, this.#loaded]) if (map.size > 100) map.delete(map.keys().next().value!);
  }
  mark(): number {
    return this.#seq;
  }
  done(since: number, loaderId?: string): boolean {
    if (loaderId === undefined || this.#loaded.has(loaderId)) return true;
    for (const id of this.#loaded) if ((this.#started.get(id) ?? 0) > since) return true;
    return false;
  }
}

/**
 * Whether typing goes to a text field, run in the viewed page; a phone shows its keyboard while it does (the browser
 * has none of its own). Either the page's focused element takes typing (a text input, a text area or an editable
 * element, looked for through open shadow roots and same-origin frames), or Chromium's own UI has the focus: the
 * address bar, and the find bar. The page then loses focus while it stays the tab in front (document.hasFocus() is
 * false, visibilityState visible). Nothing else on screen takes focus from it: there is no window manager and no
 * other window, and Chromium's menus (the app menu, a page's context menu) leave the page focused. A tab behind
 * another is never focused. Focus emulation (Emulation.setFocusEmulationEnabled) would keep hasFocus() true and hide
 * the address bar; nothing turns it on (browser-tools connects with noDefaults).
 */
export const TEXT_FOCUS_EXPRESSION = `(() => {
  if (document.visibilityState !== 'visible') return false;
  if (!document.hasFocus()) return true;
  let e = document.activeElement;
  for (;;) {
    if (e && e.shadowRoot && e.shadowRoot.activeElement) e = e.shadowRoot.activeElement;
    else if (e && (e.tagName === 'IFRAME' || e.tagName === 'FRAME') && e.contentDocument && e.contentDocument.activeElement)
      e = e.contentDocument.activeElement;
    else break;
  }
  if (!e) return false;
  if (e.isContentEditable) return true;
  if (e.tagName === 'TEXTAREA') return !e.readOnly && !e.disabled;
  if (e.tagName !== 'INPUT') return false;
  const type = (e.getAttribute('type') || 'text').toLowerCase();
  return !e.readOnly && !e.disabled &&
    !['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit'].includes(type);
})()`;

/** Never queue an agent call behind handback or an input release stuck in CDP. */
export async function agentLeaseReady(arbiter: TakeoverArbiter, ready: Promise<void>): Promise<void> {
  arbiter.assert('agent');
  const epoch = arbiter.epoch;
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      ready,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new NotInControl('agent')), 1000);
      }),
    ]);
    arbiter.assertLease(epoch);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The host shares one attach among all its pages and tags each page's message with `ref`; the replies meant for one
 * client (pong, error) carry it back so the host can route them.
 */
export const replyRef = (message: Json) => (typeof message.ref === 'number' ? { ref: message.ref } : {});
