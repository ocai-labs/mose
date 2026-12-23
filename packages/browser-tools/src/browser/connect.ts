import { type Browser, chromium, type Dialog } from 'playwright-core';
import { unavailable } from './call-scope.ts';
import type { BrowserControl } from './control.ts';
import type { HandedBackChecks } from './detection.ts';
import type { ElementIds } from './element-registry.ts';
import { BrowserSession } from './tools.ts';

/** Connect inside agent-core on browser-net. Keep the original Host browser-cdp:9222:
 * the browser relay rejects localhost/forwarded authorities. Reuse the persistent default
 * context; no new profile/window, UA changes, emulation, or browser settings.
 * noDefaults preserves the console's focus/media behavior. close disconnects this CDP client.
 */
export async function connectBrowser(
  options: { control?: BrowserControl; endpoint?: string; elementIds?: ElementIds; handedBack?: HandedBackChecks } = {},
): Promise<BrowserSession> {
  const endpoint = options.endpoint ?? 'http://browser-cdp:9222';
  const parsed = new URL(endpoint);
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password)
    throw new Error('Invalid CDP endpoint');
  let browser: Browser | undefined;
  let closed = false;
  let disconnected: (() => void) | undefined;
  let dialogs: ((dialog: Dialog) => void) | undefined;
  const discard = (old: Browser) => {
    void old.close().catch(() => {});
  };
  const open = async (timeout: number) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pending = chromium.connectOverCDP(endpoint, { noDefaults: true, timeout });
    let next: Browser;
    try {
      next = await Promise.race([
        pending,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(unavailable()), timeout);
        }),
      ]);
    } catch (error) {
      // A timed-out attempt must never replace the connection of a later call.
      void pending.then(discard, () => {});
      throw error;
    } finally {
      clearTimeout(timer);
    }
    if (closed || !next.isConnected() || !next.contexts()[0]) {
      discard(next);
      throw unavailable();
    }
    browser = next;
    next.contexts()[0]?.on('dialog', dialog => dialogs?.(dialog));
    next.on('disconnected', () => {
      if (browser === next) {
        browser = undefined;
        disconnected?.();
      }
    });
  };
  await open(15_000);
  return new BrowserSession(
    {
      pages: () => browser?.contexts()[0]?.pages() ?? [],
      async newPage() {
        const context = browser?.contexts()[0];
        if (!context) throw unavailable();
        return context.newPage();
      },
      isConnected: () => browser?.isConnected() ?? false,
      onDisconnected: listener => {
        disconnected = listener;
      },
      onDialog: listener => {
        dialogs = listener;
      },
      async reconnect() {
        const old = browser;
        browser = undefined;
        if (old) discard(old);
        for (let attempt = 0; attempt < 2 && !closed; attempt++) {
          try {
            await open(1500);
            return;
          } catch {
            /* Keep errors fixed: CDP exceptions can include page data. */
          }
          if (attempt === 0 && !closed) await new Promise(resolve => setTimeout(resolve, 150));
        }
        throw unavailable();
      },
      async close() {
        closed = true;
        const old = browser;
        browser = undefined;
        if (old) await old.close();
      },
    },
    options.control,
    options.elementIds,
    options.handedBack,
  );
}
