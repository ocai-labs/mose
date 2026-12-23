// The browser takeovers the right panel's Takeovers tab lists: one entry from when the user
// took the browser to when they gave it back, newest first, at most `max`, kept as JSON (main's meta) across restarts.
// - holder 'user' opens an entry (one is open at a time; a repeat only adds the conversation it was missing, with
//   that wait's reason and the page). The page's url (without its query) and the wait's reason are as the caller
//   gives them, clipped.
// - holder 'agent' closes the open entry (returnedAt).
// - holder undefined (the console cannot be reached) changes nothing: whether the user still holds it is unknown, and
//   the state the console reports when it is back decides (after a restart, 'agent' closes an entry left open).
// - A stored list that does not parse is dropped (logged), never thrown.
import { type ChatItem, type Takeover, TakeoverSchema } from '@mose/protocol';
import { z } from 'zod';

export interface TakeoverStore {
  get(): string | undefined;
  set(value: string): void;
}

const ListSchema = z.array(TakeoverSchema);

/**
 * What a takeover was about: the wait's reason (the host's words), and the page the browser was on: as the console
 * last said (`page`), else where the waiting conversation's (else the browser owner's) latest browser step was.
 */
export function takeoverAbout(
  browser: {
    waitingConversation: string | undefined;
    owner: string | undefined;
    waitingIn(conversation: string): { text: string } | undefined;
  },
  items: (conversation: string) => readonly ChatItem[],
  page?: string,
): TakeoverAbout {
  const waiting = browser.waitingConversation;
  const where = waiting ?? browser.owner;
  const step = page
    ? undefined
    : (where === undefined ? [] : items(where)).findLast(
        item => item.kind === 'tool' && item.presentation?.url !== undefined,
      );
  const url = page || (step?.kind === 'tool' ? step.presentation?.url : undefined);
  return {
    ...(url ? { url } : {}),
    ...(waiting === undefined ? {} : { reason: browser.waitingIn(waiting)?.text }),
  };
}

export interface TakeoverAbout {
  url?: string | undefined;
  reason?: string | undefined;
}

const URL_MAX = 2048;
const REASON_MAX = 300;

/** The url without its query or fragment (it can carry tokens), and the reason, each clipped; empty ones left out. */
function aboutOf(about: TakeoverAbout): Pick<Takeover, 'url' | 'reason'> {
  let url: string | undefined;
  try {
    const parsed = about.url ? new URL(about.url) : undefined;
    if (parsed && (parsed.protocol === 'http:' || parsed.protocol === 'https:'))
      url = `${parsed.origin}${parsed.pathname}`.slice(0, URL_MAX);
  } catch {
    url = undefined;
  }
  const reason = about.reason?.trim().slice(0, REASON_MAX);
  return { ...(url ? { url } : {}), ...(reason ? { reason } : {}) };
}

export class TakeoverLog {
  readonly #store: TakeoverStore;
  readonly #max: number;
  readonly #now: () => number;
  readonly #log: (line: string) => void;
  #list: Takeover[];

  constructor(store: TakeoverStore, max = 50, options: { now?(): number; log?(line: string): void } = {}) {
    this.#store = store;
    this.#max = Math.max(1, max);
    this.#now = options.now ?? Date.now;
    this.#log = options.log ?? (line => console.error(line));
    this.#list = this.#load();
  }

  /** The browser's holder changed (TakeoverLock); conversation: whose wait the user took it for, if any, and about:
   * the page and that wait's reason. True when the list changed (pages get the new one). */
  holderChanged(holder: 'agent' | 'user' | undefined, conversation?: string, about: TakeoverAbout = {}): boolean {
    const latest = this.#list[0];
    const open = latest?.returnedAt === undefined ? latest : undefined;
    const next =
      holder === 'user' ? this.#taken(open, conversation, about) : holder === 'agent' ? this.#returned(open) : [];
    if (!next.length) return false;
    this.#list = next;
    this.#save();
    return true;
  }

  /** The list once the user holds the browser; [] when it stays as it is. */
  #taken(open: Takeover | undefined, conversation: string | undefined, about: TakeoverAbout): Takeover[] {
    if (!open) {
      const entry: Takeover = { tookOverAt: this.#iso(), ...(conversation ? { conversation } : {}), ...aboutOf(about) };
      return [entry, ...this.#list].slice(0, this.#max);
    }
    if (open.conversation !== undefined || !conversation) return [];
    return [{ ...open, conversation, ...aboutOf(about) }, ...this.#list.slice(1)];
  }

  /** The list once the agent holds it again; [] when nothing was open. */
  #returned(open: Takeover | undefined): Takeover[] {
    return open ? [{ ...open, returnedAt: this.#iso() }, ...this.#list.slice(1)] : [];
  }

  /** Newest first. */
  list(): Takeover[] {
    return this.#list.map(entry => ({ ...entry }));
  }

  #iso() {
    return new Date(this.#now()).toISOString();
  }

  #load(): Takeover[] {
    const raw = this.#store.get();
    if (raw === undefined) return [];
    try {
      return ListSchema.parse(JSON.parse(raw)).slice(0, this.#max);
    } catch (error) {
      this.#log(`[takeover] the stored takeovers were unreadable and are dropped: ${(error as Error).message}`);
      return [];
    }
  }

  #save() {
    try {
      this.#store.set(JSON.stringify(this.#list));
    } catch (error) {
      this.#log(`[takeover] saving the takeovers failed: ${(error as Error).message}`);
    }
  }
}
