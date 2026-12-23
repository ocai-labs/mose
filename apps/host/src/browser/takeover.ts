// Who holds the browser, from agent-core's console (the takeover lock, `exec -T agent-core node /app/attach.mjs`).
// The host keeps one console session open, asks it to hand the browser to the user or back, and follows its state:
// when the user hands control back (user → agent), the handback is reported once. The same state says whether the
// browser is connected, its page (address and title), a JavaScript dialog waiting there and whether a text field has focus (BrowserState),
// and the user's answer to the dialog goes back the same way.
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { BrowserDialog } from '@mose/protocol';

export type Holder = 'agent' | 'user';

/** The browser as the console's state line has it; OFF_STATE while the console cannot be reached. */
export interface BrowserState {
  connected: boolean;
  url: string;
  /** The page's title; absent when it has none. */
  title?: string;
  dialog?: BrowserDialog;
  textFocus: boolean;
}
export const OFF_STATE: BrowserState = { connected: false, url: '', textFocus: false };

const MAX_URL = 8192;
const MAX_TITLE = 1024;
const MAX_DIALOG = 4096;

/** The browser fields of one console state line, checked before they are believed. */
export function browserState(line: Record<string, unknown>): BrowserState {
  const { browserConnected, url, title, dialog, textFocus } = line;
  const state: BrowserState = {
    connected: browserConnected === true,
    url: typeof url === 'string' ? url.slice(0, MAX_URL) : '',
    textFocus: textFocus === true,
  };
  if (typeof title === 'string' && title) state.title = title.slice(0, MAX_TITLE);
  if (dialog && typeof dialog === 'object') {
    const { type, message } = dialog as Record<string, unknown>;
    if (typeof type === 'string' && typeof message === 'string')
      state.dialog = { type: type.slice(0, 32), message: message.slice(0, MAX_DIALOG) };
  }
  return state;
}

const sameState = (a: BrowserState, b: BrowserState) =>
  a.connected === b.connected &&
  a.url === b.url &&
  a.title === b.title &&
  a.textFocus === b.textFocus &&
  a.dialog?.type === b.dialog?.type &&
  a.dialog?.message === b.dialog?.message;

export interface TakeoverOptions {
  attach(): ChildProcessWithoutNullStreams;
  /** Lets the viewer's VNC input reach the browser exactly while the user holds it (best effort). */
  setViewerInput?(on: boolean): Promise<void>;
  log?: (line: string) => void;
  retryMs?: number;
}

export class TakeoverLock {
  readonly #options: TakeoverOptions;
  #child: ChildProcessWithoutNullStreams | undefined;
  #holder: Holder | undefined;
  #browser: BrowserState = OFF_STATE;
  #closed = false;
  #retry: ReturnType<typeof setTimeout> | undefined;
  #listeners = new Set<(holder: Holder | undefined, handback: boolean) => void>();
  #browserListeners = new Set<(state: BrowserState) => void>();

  constructor(options: TakeoverOptions) {
    this.#options = options;
  }

  /** undefined while the console cannot be reached. */
  get holder(): Holder | undefined {
    return this.#holder;
  }

  /** The browser as the console last said; OFF_STATE while the console cannot be reached. */
  get browser(): BrowserState {
    return this.#browser;
  }

  /** Called whenever `browser` changes. */
  watchBrowser(listener: (state: BrowserState) => void): () => void {
    this.#browserListeners.add(listener);
    return () => this.#browserListeners.delete(listener);
  }

  /** `handback`: the user just gave control back to the agent. */
  subscribe(listener: (holder: Holder | undefined, handback: boolean) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  start() {
    if (this.#closed || this.#child) return;
    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.#options.attach();
    } catch {
      this.#scheduleRetry();
      return;
    }
    this.#child = child;
    let buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        // Only state lines matter; the console's logs and frames are never parsed further.
        if (!line.startsWith('{"t":"state"')) continue;
        try {
          const state = JSON.parse(line) as Record<string, unknown>;
          const { controller } = state;
          if (controller === 'agent' || controller === 'user') this.#set(controller);
          this.#setBrowser(browserState(state));
        } catch {
          /* not a state line after all */
        }
      }
      if (buffer.length > 1024 * 1024) buffer = '';
    });
    child.stderr.resume();
    child.stdin.on('error', () => {});
    this.#write({ t: 'hello', watch: false });
    const ended = () => {
      if (this.#child !== child) return;
      this.#child = undefined;
      this.#set(undefined);
      this.#setBrowser(OFF_STATE);
      this.#scheduleRetry();
    };
    child.once('exit', ended);
    child.once('error', ended);
  }

  /** The user takes the browser: the console revokes the agent's control before it answers. */
  takeover(): boolean {
    return this.#write({ t: 'takeover' });
  }

  /** The user hands it back (the page's browser.release). */
  handBack(): boolean {
    return this.#write({ t: 'release' });
  }

  /** The user answers the page's JavaScript dialog; the console takes it only while the user holds the browser. */
  answerDialog(accept: boolean): boolean {
    return this.#write({ t: 'dialog', accept });
  }

  close() {
    this.#closed = true;
    clearTimeout(this.#retry);
    this.#child?.stdin.end();
    this.#child?.kill();
    this.#child = undefined;
  }

  #write(message: object): boolean {
    if (!this.#child?.stdin.writable) return false;
    this.#child.stdin.write(`${JSON.stringify(message)}\n`);
    return true;
  }

  #set(holder: Holder | undefined) {
    if (holder === this.#holder) return;
    const handback = this.#holder === 'user' && holder === 'agent';
    this.#holder = holder;
    void this.#options
      .setViewerInput?.(holder === 'user')
      .catch(() => this.#options.log?.('[browser] viewer input not set'));
    for (const listener of [...this.#listeners]) listener(holder, handback);
  }

  #setBrowser(state: BrowserState) {
    if (sameState(state, this.#browser)) return;
    this.#browser = state;
    for (const listener of [...this.#browserListeners]) listener(state);
  }

  #scheduleRetry() {
    if (this.#closed || this.#retry) return;
    this.#retry = setTimeout(() => {
      this.#retry = undefined;
      this.start();
    }, this.#options.retryMs ?? 2000);
    this.#retry.unref?.();
  }
}
