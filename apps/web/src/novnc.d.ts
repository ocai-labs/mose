// The part of noVNC's RFB class (docs/API.md of @novnc/novnc) that lib/connection/desktop.ts uses.
declare module '@novnc/novnc/lib/rfb.js' {
  class RFB extends EventTarget {
    constructor(target: HTMLElement, urlOrChannel: string | WebSocket, options?: { shared?: boolean });
    viewOnly: boolean;
    scaleViewport: boolean;
    resizeSession: boolean;
    background: string;
    focus(): void;
    disconnect(): void;
    sendKey(keysym: number, code: string | null, down?: boolean): void;
  }
  export type RFBClass = typeof RFB;
  export default RFB;
}
