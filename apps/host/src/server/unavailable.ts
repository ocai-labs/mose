// Page messages the host has not built yet: each answers `error` with code 'unavailable' and
// the request's requestId, and the page shows its empty state ("Not connected yet") instead of a failure. A domain
// built for real replaces its line in pages.ts with its own handlers.
import type { ClientMessageKind, ClientMessageOf } from '@mose/protocol';

export const UNAVAILABLE = 'unavailable';
export const UNAVAILABLE_TEXT = 'This is not connected yet.';

/** One handler per kind, each answering through `answer` with the message's requestId. */
export function unavailableHandlers<K extends ClientMessageKind, P>(
  kinds: readonly K[],
  answer: (page: P, requestId: string | undefined) => void,
): { [Kind in K]: (page: P, message: ClientMessageOf<Kind>) => void } {
  const handler = (page: P, message: ClientMessageOf<K>) =>
    answer(page, 'requestId' in message ? message.requestId : undefined);
  return Object.fromEntries(kinds.map(kind => [kind, handler])) as unknown as {
    [Kind in K]: (page: P, message: ClientMessageOf<Kind>) => void;
  };
}
