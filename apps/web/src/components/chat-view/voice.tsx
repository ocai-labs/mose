// The composer's dictation: the mic button, and the recording bar that takes the input row's
// place while the user speaks. The words go into the message field; nothing is sent.
import { Mic, Square, Trash2 } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef } from 'react';
import { InputGroupButton } from '@/components/ui/input-group';
import { Spinner } from '@/components/ui/spinner';
import type { DictationState, PartialText } from '@/hooks/use-dictation.ts';
import { t } from '@/lib/i18n.ts';
import { cn } from '@/lib/utils';
import { formatDuration, partialParts } from '@/lib/voice/dictation.ts';

/** + and the mic: ghost icons with a round wash on hover, darker than the pill (muted is no darker than secondary). */
export const composerIcon = 'size-8 rounded-full text-foreground hover:bg-foreground/8 dark:hover:bg-foreground/10';

interface MicButtonProps {
  /** Speech input has a model; without one the button opens Settings → AI services. */
  available: boolean;
  disabled: boolean;
  onClick(): void;
}

/** Starts dictation; while it runs the input row becomes the DictationBar. */
export function MicButton({ available, disabled, onClick }: MicButtonProps) {
  const label = available
    ? t('Dictate a message')
    : t('Dictation needs a speech input model in Settings → AI services');
  return (
    <InputGroupButton
      size="icon-sm"
      className={cn(composerIcon, !available && 'opacity-60')}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
    >
      <Mic className="size-4.5" />
    </InputGroupButton>
  );
}

/** True while the composer shows the DictationBar instead of its field. */
export const dictating = (state: DictationState) => state.phase !== 'idle';

interface DictationBarProps {
  /** The field's height when dictation started (px): the bar keeps the row that tall, its controls at the bottom. */
  height?: number;
  state: DictationState;
  elapsed: number;
  stream: MediaStream | null;
  /** The text so far, from a service with partials. */
  partial?: PartialText | undefined;
  onCancel(): void;
  onStop(): void;
}

/**
 * The composer's input row while dictating: [trash] [time] [live text or waveform] [stop], in place of + / field /
 * mic / send. The row keeps the height the field had, so the pill does not change size.
 * Starting: "Starting…" where the field was. Recording: the time, and the words heard so far when the service shows
 * them (the part that may still change muted) beside a small level meter; otherwise the waveform. Finishing
 * (transcribing): everything holds still and Stop spins.
 */
export function DictationBar({ height = 0, state, elapsed, stream, partial, onCancel, onStop }: DictationBarProps) {
  const bar = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (bar.current) bar.current.style.minHeight = height > 0 ? `${height}px` : '';
  }, [height]);
  const recording = state.phase === 'recording';
  const finishing = state.phase === 'transcribing';
  const status = recording
    ? t('Listening for dictation')
    : finishing
      ? t('Finishing dictation')
      : t('Starting dictation');
  const words = partial?.text ? partialParts(partial.text, partial.stable) : undefined;
  return (
    <div ref={bar} className="flex min-h-8 w-full min-w-0 items-end gap-2" role="status" aria-label={status}>
      <InputGroupButton
        size="icon-sm"
        className="size-8 shrink-0 rounded-full bg-background/60 text-foreground hover:bg-background"
        aria-label={t('Cancel recording')}
        title={t('Cancel recording')}
        onClick={onCancel}
      >
        <Trash2 className="size-4.5" />
      </InputGroupButton>
      {state.phase === 'starting' ? (
        <span className="flex h-8 min-w-0 flex-1 items-center px-1 text-muted-foreground">{t('Starting…')}</span>
      ) : (
        <>
          <span
            className="flex h-8 w-11 shrink-0 items-center justify-end text-muted-foreground tabular-nums"
            aria-hidden
          >
            {formatDuration(elapsed)}
          </span>
          {words ? (
            <>
              {/* One line that keeps its end in view: the overflow goes off the left edge. */}
              <span
                className="flex h-8 min-w-0 flex-1 items-center justify-end overflow-hidden whitespace-nowrap text-[15px]"
                data-partial
              >
                <span>
                  {words.stable}
                  <span className="text-muted-foreground">{words.unstable}</span>
                </span>
              </span>
              <Waveform stream={stream} className="mb-0.5 h-7 w-10 shrink-0 text-primary" />
            </>
          ) : (
            <Waveform stream={stream} className="mb-0.5 h-7 min-w-0 flex-1 text-primary" />
          )}
        </>
      )}
      <InputGroupButton
        size="icon-sm"
        className="size-8 shrink-0 rounded-full bg-background/60 text-foreground hover:bg-background"
        aria-label={t('Stop recording')}
        title={t('Stop recording')}
        disabled={!recording}
        onClick={onStop}
      >
        {finishing ? <Spinner /> : <Square className="size-3.5! fill-current" />}
      </InputGroupButton>
    </div>
  );
}

/** Bar width and gap (CSS px): a row of dots that rise with the voice and move to the left, newest on the right. */
const BAR = 3;
const GAP = 3;
const STEP = BAR + GAP;
/** A new bar enters every this many ms; in between the row slides left a fraction of a bar on every frame. */
const SAMPLE_MS = 70;
/** How far a bar moves toward the newly measured level per sample: rising fast, falling slower. */
const RISE = 0.7;
const FALL = 0.35;

/**
 * The live microphone level as a scrolling row of bars, drawn on a canvas. Its color is the element's text color.
 * Without a stream (transcribing) the last picture stays as it was.
 *
 * Drawn on every animation frame: the row slides by the time since the last bar entered, so it moves evenly instead
 * of jumping a whole bar 14 times a second, and each new bar eases toward the measured level.
 */
export function Waveform({ stream, className }: { stream: MediaStream | null; className?: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const levels = useRef<number[]>([]);

  useEffect(() => {
    const element = canvas.current;
    if (!element || !stream) return;
    const pen = element.getContext('2d');
    if (!pen || typeof AudioContext === 'undefined') return;
    const context = new AudioContext();
    const analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    const source = context.createMediaStreamSource(stream);
    source.connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    const history = levels.current;
    let frame = 0;
    let last = performance.now();
    let width = 0;
    let height = 0;
    let ratio = 0;
    let color = '';

    // Size and color are read when they change, not on every frame.
    const measure = () => {
      ratio = window.devicePixelRatio || 1;
      width = element.clientWidth;
      height = element.clientHeight;
      element.width = Math.round(width * ratio);
      element.height = Math.round(height * ratio);
      color = getComputedStyle(element).color;
    };
    measure();
    const resized = new ResizeObserver(measure);
    resized.observe(element);

    const level = () => {
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (const sample of samples) sum += sample * sample;
      // Speech RMS sits around 0.02–0.2; the square root spreads quiet and loud voices over the height.
      return Math.min(1, Math.sqrt(Math.sqrt(sum / samples.length) * 6));
    };

    const draw = (now: number) => {
      frame = requestAnimationFrame(draw);
      // Back from a hidden tab, start fresh rather than adding a burst of bars.
      if (now - last > SAMPLE_MS * 10) last = now - SAMPLE_MS;
      const count = Math.max(1, Math.ceil(width / STEP) + 1);
      while (now - last >= SAMPLE_MS) {
        last += SAMPLE_MS;
        addLevel(history, level(), count);
      }
      paintBars(pen, history, { width, height, ratio, color, shift: ((now - last) / SAMPLE_MS) * STEP });
    };
    frame = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(frame);
      resized.disconnect();
      source.disconnect();
      void context.close();
    };
  }, [stream]);

  return <canvas ref={canvas} className={className} aria-hidden />;
}

/** A new bar, eased toward the measured level (rising fast, falling slower); the row keeps `count` bars. */
function addLevel(history: number[], target: number, count: number) {
  const previous = history[history.length - 1] ?? 0;
  history.push(previous + (target - previous) * (target > previous ? RISE : FALL));
  if (history.length > count) history.splice(0, history.length - count);
}

/** The row of bars: the newest at the right edge, sliding left by `shift` until the next one takes its place. */
function paintBars(
  pen: CanvasRenderingContext2D,
  history: readonly number[],
  {
    width,
    height,
    ratio,
    color,
    shift,
  }: { width: number; height: number; ratio: number; color: string; shift: number },
) {
  pen.setTransform(ratio, 0, 0, ratio, 0, 0);
  pen.clearRect(0, 0, width, height);
  pen.fillStyle = color;
  for (let i = 0; i < history.length; i++) {
    const age = history.length - 1 - i;
    const x = width - BAR - age * STEP - shift;
    if (x < -BAR) continue;
    // Silence is a dot; the voice lifts it into a bar. Older bars on the left fade a little.
    const bar = Math.max(BAR, history[i]! * height);
    pen.globalAlpha = 0.45 + 0.55 * Math.max(0, Math.min(1, x / width));
    pen.beginPath();
    pen.roundRect(x, (height - bar) / 2, BAR, bar, BAR / 2);
    pen.fill();
  }
  pen.globalAlpha = 1;
}
