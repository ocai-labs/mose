import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  Dictation,
  type DictationParts,
  type DictationProblem,
  type DictationResult,
} from '@/lib/voice/dictation-controller.ts';

export type {
  DictationProblem,
  DictationResult,
  DictationState,
  PartialText,
} from '@/lib/voice/dictation-controller.ts';

/**
 * Dictation for a component (lib/voice/dictation-controller.ts): its view (state, elapsed audio, the live stream,
 * partial text) and start / stop / cancel. The handlers are read when the answer comes, so they may change between
 * renders. A component that goes away drops what it was dictating. maxMs: the most audio it records (the host's limit
 * less a second by default).
 */
export function useDictation({
  onText,
  onFail,
  maxMs,
  parts,
}: {
  onText(result: DictationResult): void;
  onFail(problem: DictationProblem): void;
  maxMs?: number;
  /** For tests. */
  parts?: Partial<DictationParts>;
}) {
  const handlers = useRef({ onText, onFail });
  handlers.current = { onText, onFail };
  const [dictation] = useState(
    () =>
      new Dictation(
        {
          onText: result => handlers.current.onText(result),
          onFail: problem => handlers.current.onFail(problem),
        },
        { maxMs, ...(parts ? { parts } : {}) },
      ),
  );
  const view = useSyncExternalStore(dictation.subscribe, dictation.getView, dictation.getView);
  // Cancel only: under StrictMode the same controller is mounted again and must still work.
  useEffect(() => () => dictation.cancel(), [dictation]);
  return { ...view, start: dictation.start, stop: dictation.stop, cancel: dictation.cancel };
}
