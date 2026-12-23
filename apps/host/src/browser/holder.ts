// The host following the box browser's console (the takeover lock): who holds the browser, what the user took it
// for (the takeover log), the handback that continues a waiting task, and the browser's state, all sent to the pages.
import { MAIN, type ServerMessage } from '@mose/protocol';
import type { Conversations } from '../chat/conversations.ts';
import type { TranscriptStore } from '../chat/transcript.ts';
import { HANDBACK_CONTEXT } from '../chat/turn-input.ts';
import type { AgentBrowser } from './agent-browser.ts';
import type { BrowserGuard } from './guard.ts';
import type { TakeoverLock } from './takeover.ts';
import { TakeoverLog, takeoverAbout } from './takeover-log.ts';

export interface FollowBrowserParts {
  lock: TakeoverLock;
  browser: AgentBrowser;
  chats: Conversations;
  store: TranscriptStore;
  broadcast(message: ServerMessage): void;
  guard?: BrowserGuard | undefined;
  log(line: string): void;
}

/** Subscribes to the lock (before it starts) and returns the takeover log, kept in main's meta. */
export function followBrowser({ lock, browser, chats, store, broadcast, guard, log }: FollowBrowserParts): TakeoverLog {
  const takeovers = new TakeoverLog(
    { get: () => store.getMeta(MAIN, 'takeovers'), set: value => store.setMeta(MAIN, 'takeovers', value) },
    50,
    { log },
  );
  lock.subscribe((holder, handback) => {
    broadcast({ t: 'browser.holder', holder: holder ?? 'none' });
    // What the user took it for: the page it was on (the console's state before this one) and the wait's reason.
    const about =
      holder === 'user'
        ? takeoverAbout(browser, where => chats.get(where)?.snapshot().items ?? [], lock.browser.url)
        : {};
    if (takeovers.holderChanged(holder, browser.waitingConversation, about))
      broadcast({ t: 'takeovers', takeovers: takeovers.list() });
    if (holder) for (const conversation of chats.all()) conversation.browserHolder(holder);
    guard?.setUserControl(holder === 'user');
    // The user gave the browser back while a task waited: that conversation's task continues by itself. A wait
    // whose topic was deleted is only resumed. With no wait, the next task still gets a browser it can use.
    if (handback)
      void browser.userHandedBack().then(id => {
        if (id === undefined) return;
        const conversation = chats.get(id);
        conversation?.resumeAfterHandback(HANDBACK_CONTEXT);
        // Nothing resumed: the browser it kept is free for the others. A turn waiting for a slot let it go already;
        // one waiting for the window's summary keeps it.
        if (!conversation?.busy) browser.letGo(id);
      });
  });
  // The browser's connection, page, dialog and focused field (the console's state), for the pages' browser view.
  lock.watchBrowser(state => broadcast({ t: 'browser.state', ...state }));
  return takeovers;
}
