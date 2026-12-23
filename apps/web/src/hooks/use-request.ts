import { type DependencyList, useCallback, useEffect, useState } from 'react';
import { isUnavailable } from '@/lib/connection/domain.ts';

export interface RequestState<T> {
  data?: T | undefined;
  error?: string | undefined;
  /** The host has not built this yet: show NotConnected, not the error. */
  unavailable?: boolean | undefined;
}

/** Asks the host whenever `deps` change and keeps the latest answer; one that arrives after a later
 * change is dropped. Without `request` (offline, nothing selected) nothing is asked. A failure keeps the
 * previous data next to the error. `reset` clears the old answer as soon as deps change; otherwise it stays
 * on screen while the next one loads. The setter is for actions that return the new value; `retry` asks
 * again with the same deps (the error clears while it loads). */
export function useRequest<T>(request: (() => Promise<T>) | undefined, deps: DependencyList, reset = false) {
  const [state, setState] = useState<RequestState<T>>({});
  const [attempt, setAttempt] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the caller supplies the dependency list and attempt is Retry's trigger; request and reset are read fresh on each run by design
  useEffect(() => {
    if (reset) setState({});
    if (!request) return;
    let live = true;
    request().then(
      data => {
        if (live) setState({ data });
      },
      (failure: Error) => {
        if (!live) return;
        if (isUnavailable(failure)) setState({ unavailable: true });
        else setState(previous => ({ data: previous.data, error: failure.message }));
      },
    );
    return () => {
      live = false;
    };
  }, [...deps, attempt]);
  const retry = useCallback(() => {
    setState(previous => ({ data: previous.data }));
    setAttempt(count => count + 1);
  }, []);
  return [state, setState, retry] as const;
}
