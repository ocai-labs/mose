// Calls are not built yet: the header's Call button opens the call card as a preview, so its
// look can be judged. Nothing listens or speaks: the mute buttons only flip, and End call closes the card. The real
// call will replace this store with its controller and keep the card.
import { useSyncExternalStore } from 'react';

export interface CallPreviewSnapshot {
  open: boolean;
  micMuted: boolean;
  speakerMuted: boolean;
}

const CLOSED: CallPreviewSnapshot = { open: false, micMuted: false, speakerMuted: false };

export class CallPreview {
  #snapshot = CLOSED;
  readonly #listeners = new Set<() => void>();

  readonly subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };
  readonly getSnapshot = () => this.#snapshot;

  open() {
    if (!this.#snapshot.open) this.#set({ ...CLOSED, open: true });
  }
  hangUp() {
    this.#set(CLOSED);
  }
  setMicMuted(micMuted: boolean) {
    if (this.#snapshot.open) this.#set({ ...this.#snapshot, micMuted });
  }
  setSpeakerMuted(speakerMuted: boolean) {
    if (this.#snapshot.open) this.#set({ ...this.#snapshot, speakerMuted });
  }

  #set(next: CallPreviewSnapshot) {
    this.#snapshot = next;
    for (const listener of this.#listeners) listener();
  }
}

/** The page's one call card. */
export const callPreview = new CallPreview();

export const useCallPreview = (): CallPreviewSnapshot =>
  useSyncExternalStore(callPreview.subscribe, callPreview.getSnapshot, callPreview.getSnapshot);
