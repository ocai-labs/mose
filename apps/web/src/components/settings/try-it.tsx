// Settings → AI services → Speech input → Try it: records 5 seconds through the same dictation as the composer and
// shows what came back and how soon. The button sits in the Speech input row; what it heard opens under it.
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { type DictationProblem, type DictationResult, useDictation } from '@/hooks/use-dictation.ts';
import { useSituation } from '@/lib/connection/context.ts';
import { intlLocale, t } from '@/lib/i18n.ts';
import { formatDuration, partialParts, sttErrorText } from '@/lib/voice/dictation.ts';

/** "Try it" records this long. */
export const TRY_MS = 5000;

export type TryOutcome = { result: DictationResult } | { problem: string } | undefined;

/** What Try it shows: its status while it runs, the words heard so far, and the last outcome. */
export interface TryItState {
  status: string | undefined;
  busy: boolean;
  recording: boolean;
  partial: { text: string; stable: number } | undefined;
  outcome: TryOutcome;
  onStart(): void;
  onStop(): void;
}

/** Try it's dictation: up to 5 s, its text or why it failed. */
export function useTryIt(): TryItState {
  const [outcome, setOutcome] = useState<TryOutcome>();
  const dictation = useDictation({
    maxMs: TRY_MS,
    onText: result => setOutcome({ result }),
    onFail: (problem: DictationProblem) =>
      setOutcome({ problem: problem.kind === 'microphone' ? problem.reason : sttErrorText(problem.code) }),
  });
  const { phase } = dictation.state;
  const busy = phase !== 'idle';
  const status =
    phase === 'starting'
      ? t('Starting…')
      : phase === 'recording'
        ? t('Listening… {time} / {limit}', { time: formatDuration(dictation.elapsed), limit: formatDuration(TRY_MS) })
        : phase === 'transcribing'
          ? t('Transcribing…')
          : undefined;
  return {
    status,
    busy,
    recording: phase === 'recording',
    partial: busy ? dictation.partial : undefined,
    outcome: busy ? undefined : outcome,
    onStart: () => {
      setOutcome(undefined);
      void dictation.start();
    },
    onStop: () => void dictation.stop(),
  };
}

/** Try it, or Stop while it records (a spinner while it starts or finishes). */
export function TryItButton({ state }: { state: Pick<TryItState, 'busy' | 'recording' | 'onStart' | 'onStop'> }) {
  const offline = useSituation().blocked.actions;
  if (state.busy)
    return (
      <Button
        variant="ghost"
        size="sm"
        className="shrink-0 rounded-full"
        disabled={!state.recording}
        onClick={state.onStop}
      >
        {state.recording ? t('Stop') : <Spinner />}
      </Button>
    );
  return (
    <Button variant="ghost" size="sm" className="shrink-0 rounded-full" disabled={offline} onClick={state.onStart}>
      {t('Try it')}
    </Button>
  );
}

/** What Try it heard: the live words (the part that may change muted), then the text and how soon it came. */
export function TryItResult({ state }: { state: Pick<TryItState, 'partial' | 'outcome'> }) {
  const { partial, outcome } = state;
  const words = partial?.text ? partialParts(partial.text, partial.stable) : undefined;
  if (!words && !outcome) return null;
  const seconds = (ms: number) =>
    (ms / 1000).toLocaleString(intlLocale(), { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  return (
    <div className="border-foreground/8 border-t py-2.5 text-subheadline" role="status">
      {words && (
        <p data-partial>
          {words.stable}
          <span className="text-muted-foreground">{words.unstable}</span>
        </p>
      )}
      {outcome && 'result' in outcome && (
        <>
          <p>{outcome.result.text || t('(nothing heard)')}</p>
          <p className="mt-1 text-caption-1 text-muted-foreground">
            {t('{audio} s of audio; the final text came {wait} s after you stopped.', {
              audio: seconds(outcome.result.durationMs),
              wait: seconds(outcome.result.finalMs),
            })}
          </p>
        </>
      )}
      {outcome && 'problem' in outcome && <p className="text-destructive">{outcome.problem}</p>}
    </div>
  );
}
