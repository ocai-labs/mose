// What every await inside one browser call can check: whether the call was ended early, whether the connection it
// started on is gone, and how Playwright words a document or connection that went away.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { JSHandle } from 'playwright-core';
import { BrowserCallEnded } from '../contracts.ts';
import { BrowserToolError } from './elements.ts';

/** The current call's end signal, through every await of that call (and only that call). */
export const callSignal = new AsyncLocalStorage<AbortSignal | undefined>();
/** The connection the current call started on: aborted when that connection is lost. */
export const connectionSignal = new AsyncLocalStorage<AbortSignal>();

export const unavailable = () =>
  new BrowserToolError(
    'Browser unavailable: the connection was lost; retry the call to reconnect, then take a new snapshot before using element ids',
  );
export const reconnectedElement = () =>
  new BrowserToolError(
    'Browser reconnected: previous element ids are invalid; take a new snapshot and use the new ids',
  );
export function connected(): void {
  if (connectionSignal.getStore()?.aborted) throw unavailable();
}
export function untilDisconnected<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(unavailable());
    signal.addEventListener('abort', stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
    if (signal.aborted) stop();
  });
}
/** Ends a wait when the call is ended early; the wait itself still settles in the background. */
export function ended<T>(promise: Promise<T>): Promise<T> {
  const signal = callSignal.getStore();
  if (!signal) return promise;
  promise.catch(() => {});
  if (signal.aborted) return Promise.reject(new BrowserCallEnded());
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(new BrowserCallEnded());
    signal.addEventListener('abort', stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

export const release = (handle: JSHandle | undefined) => {
  void handle?.dispose().catch(() => {});
};

/** Playwright's errors for a document that went away mid-call (a navigation replaced it). */
export const documentGone = (error: unknown) =>
  error instanceof Error &&
  /execution context (?:was destroyed|is not available)|cannot find context|target (?:page, context or browser has been )?closed|frame (?:was |has been )?detached|frame was swapped out/i.test(
    error.message,
  );
export const connectionGone = (error: unknown) =>
  error instanceof Error &&
  /target (?:page, context or browser has been )?closed|(?:browser|connection|session) (?:has been |was |is )?(?:closed|disconnected)|connection (?:lost|disposed)/i.test(
    error.message,
  );
export const transportGone = (error: unknown) =>
  connectionGone(error) &&
  error instanceof Error &&
  !/target (?:page, context or browser has been )?closed/i.test(error.message);
