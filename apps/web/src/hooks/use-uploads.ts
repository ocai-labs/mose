import type { UploadListing } from '@mose/protocol';
import { useEffect, useSyncExternalStore } from 'react';
import { useRequest } from '@/hooks/use-request.ts';
import { useAppState, useServices } from '@/lib/connection/context.ts';
import type { Session } from '@/lib/connection/session.ts';
import { type UploadCategory, uploadCategories, uploadsSignal } from '@/lib/library.ts';

// The files the user uploaded (uploads.list), shared by the Library's navigation, its views and the chat's file cards:
// one request per session and per change of uploadsSignal, whoever asks first; the others get the same answer.
let shared: { session: Session; signal: string; answer: Promise<UploadListing[]> } | undefined;

function load(session: Session, signal: string): Promise<UploadListing[]> {
  if (shared && shared.session === session && shared.signal === signal) return shared.answer;
  const answer = session.domains.library.listUploads();
  const entry = { session, signal, answer };
  shared = entry;
  // A failure is not kept: the next ask (Retry, a reconnect) goes to the host again.
  answer.catch(() => {
    if (shared === entry) shared = undefined;
  });
  return answer;
}

/** Forgets the shared answer, so the next ask (Refresh) goes to the host. */
export function forgetUploads() {
  shared = undefined;
}

// Bumped by Refresh: every view asks again.
let version = 0;
const readVersion = () => version;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
/** Every view of the uploads asks the host again. */
export function refreshUploads() {
  forgetUploads();
  version++;
  for (const listener of listeners) listener();
}

/**
 * The uploads listing, asked for when the page is online and again when a message with images comes or goes. An
 * upload, rename or delete answers with the whole list, which the Library's slice keeps (lib/connection/library.ts):
 * every view shows that at once.
 */
export function useUploads() {
  const { session } = useServices();
  const online = useAppState(state => state.link === 'open');
  const kept = useAppState(state => state.library.uploads);
  const changed = useSyncExternalStore(subscribe, readVersion, readVersion);
  const signal = `${useAppState(state => uploadsSignal(state.conversations))}#${changed}`;
  // A reconnect asks again: what was listed before the socket closed may be out of date.
  useEffect(() => {
    if (!online) forgetUploads();
  }, [online]);
  const [state, , retry] = useRequest<UploadListing[]>(online ? () => load(session, signal) : undefined, [
    session,
    online,
    signal,
  ]);
  return [{ ...state, data: kept ?? state.data }, retry] as const;
}

/** The upload categories that hold something, for the Library's navigation (empty until the listing comes). */
export function useUploadCategories(): Set<UploadCategory> {
  const [{ data }] = useUploads();
  return uploadCategories(data);
}
