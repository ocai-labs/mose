// The box's browser, shown with noVNC. One RFB connection per page, opened while the browser panel shows it and this tab
// is in front. It goes to the host's /vnc websocket, which checks the session cookie, answers {"t":"vnc.ready"} once the
// browser container's VNC socket is piped through, and from then on carries RFB only.
//
// noVNC draws into a canvas inside `host`. The panel moves `host` into its own layout while it is open; otherwise it
// waits off screen at the browser's own size.
import rfbModule, { type RFBClass } from '@novnc/novnc/lib/rfb.js';

// noVNC's npm build is CommonJS (exports.default = RFB); depending on interop the class is one or two .default deep.
const RFB: RFBClass =
  typeof rfbModule === 'function' ? rfbModule : (rfbModule as unknown as { default: RFBClass }).default;
type RFB = InstanceType<RFBClass>;

export type ScreenState = 'off' | 'connecting' | 'connected' | 'failed';

export class BrowserScreen {
  readonly host = document.createElement('div');
  readonly #parking = document.createElement('div');
  #rfb: RFB | undefined;
  #socket: WebSocket | undefined;
  #users = 0;
  #control = false;
  #state: ScreenState = 'off';
  #retry: ReturnType<typeof setTimeout> | undefined;
  #listeners = new Set<() => void>();

  constructor() {
    this.host.className = 'size-full';
    // Off screen at the browser's own size, so noVNC keeps a sensible layout while nothing shows it.
    this.#parking.className = 'pointer-events-none fixed top-0 -left-[10000px] h-[900px] w-[1440px]';
    this.#parking.setAttribute('aria-hidden', 'true');
    this.#parking.append(this.host);
    document.body.append(this.#parking);
    document.addEventListener('visibilitychange', () => this.#update());
  }

  get state(): ScreenState {
    return this.#state;
  }
  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };
  getState = () => this.#state;
  #setState(state: ScreenState) {
    if (state === this.#state) return;
    this.#state = state;
    for (const listener of this.#listeners) listener();
  }

  /** Something shows the browser; returns the release. */
  acquire(): () => void {
    this.#users++;
    this.#update();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#users--;
      this.#update();
    };
  }

  /** Shows `host` inside `target` (the panel); returns the function that parks it again. */
  place(target: HTMLElement): () => void {
    target.append(this.host);
    return () => {
      if (this.host.parentElement === target) this.#parking.append(this.host);
    };
  }

  /** The user holds the browser: their mouse and keyboard go to it. The host also gates this on the VNC server. */
  setControl(user: boolean) {
    this.#control = user;
    if (this.#rfb) {
      this.#rfb.viewOnly = !user;
      if (user) this.#rfb.focus();
    }
  }

  /**
   * Types text the page received without key events (a paste; noVNC 1.4 has no IME support): one key press per
   * character, as Unicode keysyms, which Xvnc maps onto spare keycodes. Only while the user holds the browser.
   */
  typeText(text: string) {
    if (!this.#rfb || !this.#control) return;
    for (const char of text.slice(0, 4096)) {
      const code = char.codePointAt(0)!;
      // Return and Tab have keysyms of their own; other control characters are skipped.
      const keysym = code === 10 ? 0xff0d : code === 9 ? 0xff09 : code < 0x100 ? code : 0x01000000 + code;
      if (code < 0x20 && keysym === code) continue;
      this.#rfb.sendKey(keysym, null, true);
      this.#rfb.sendKey(keysym, null, false);
    }
  }

  /** The browser view has the keyboard focus. */
  focused(): boolean {
    return this.host.contains(document.activeElement);
  }

  #update() {
    const want = this.#users > 0 && document.visibilityState === 'visible';
    if (want && !this.#socket) this.#connect();
    else if (!want && this.#socket) this.#disconnect();
  }

  #connect() {
    clearTimeout(this.#retry);
    this.#setState('connecting');
    const socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/vnc`);
    socket.binaryType = 'arraybuffer';
    this.#socket = socket;
    socket.onmessage = event => {
      if (typeof event.data !== 'string' || !event.data.includes('"vnc.ready"')) return;
      // From here on the socket carries RFB only, and noVNC owns it.
      socket.onmessage = null;
      socket.onclose = null;
      const rfb = new RFB(this.host, socket, { shared: true });
      rfb.scaleViewport = true;
      rfb.resizeSession = false;
      rfb.viewOnly = !this.#control;
      rfb.background = '#000';
      rfb.addEventListener('connect', () => {
        this.#setState('connected');
        if (this.#control) rfb.focus();
      });
      rfb.addEventListener('disconnect', () => this.#lost(rfb));
      this.#rfb = rfb;
    };
    socket.onclose = () => this.#lost(undefined);
  }

  #lost(rfb: RFB | undefined) {
    if (rfb && rfb !== this.#rfb) return;
    this.#rfb = undefined;
    this.#socket = undefined;
    this.#setState('failed');
    if (this.#users > 0 && document.visibilityState === 'visible') this.#retry = setTimeout(() => this.#update(), 2000);
  }

  #disconnect() {
    clearTimeout(this.#retry);
    const rfb = this.#rfb;
    const socket = this.#socket;
    this.#rfb = undefined;
    this.#socket = undefined;
    if (rfb) rfb.disconnect();
    else socket?.close();
    this.#setState('off');
  }
}
