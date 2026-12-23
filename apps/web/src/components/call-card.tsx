import { Mic, MicOff, PhoneOff, Volume2, VolumeX } from 'lucide-react';
import {
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { Button } from '@/components/ui/button';
import { callPreview, useCallPreview } from '@/lib/call/preview.ts';
import { useAppState } from '@/lib/connection/context.ts';
import { t } from '@/lib/i18n.ts';

/** The card: about 170 × 290 px, at the top right of the chat. */
const SIZE = { width: 170, height: 290 };
const MIN = { width: 140, height: 220 };
const MAX = { width: 420, height: 640 };
/** From the chat column's top right corner, below the header's buttons. */
const INSET = { top: 64, right: 16 };
/** Keeps the card this far inside the window. */
const MARGIN = 8;
/** Arrow keys move or resize by this much. */
const KEY_STEP = 16;

interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

const clamp = (value: number, low: number, high: number) => Math.min(Math.max(value, low), Math.max(low, high));
/** The box kept in the window and within the size limits. */
function keepInWindow(box: Box): Box {
  const width = clamp(box.width, MIN.width, Math.min(MAX.width, window.innerWidth - 2 * MARGIN));
  const height = clamp(box.height, MIN.height, Math.min(MAX.height, window.innerHeight - 2 * MARGIN));
  return {
    width,
    height,
    left: clamp(box.left, MARGIN, window.innerWidth - width - MARGIN),
    top: clamp(box.top, MARGIN, window.innerHeight - height - MARGIN),
  };
}

/** The box after a move, or a resize from the bottom left corner (the right edge stays where it is). */
function shifted(from: Box, mode: 'move' | 'resize', dx: number, dy: number): Box {
  if (mode === 'move') return keepInWindow({ ...from, left: from.left + dx, top: from.top + dy });
  const width = clamp(from.width - dx, MIN.width, MAX.width);
  return keepInWindow({ ...from, width, height: from.height + dy, left: from.left + from.width - width });
}

const ARROWS: Record<string, [number, number]> = {
  ArrowLeft: [-KEY_STEP, 0],
  ArrowRight: [KEY_STEP, 0],
  ArrowUp: [0, -KEY_STEP],
  ArrowDown: [0, KEY_STEP],
};

/**
 * Where the card is while it is open, and the handlers of its move and resize handles (pointer drags and arrow keys).
 * Placed when it opens at the top right of the chat column (the whole window without one); a smaller window keeps it
 * in view.
 */
function useCardBox(open: boolean, column: RefObject<HTMLElement | null>) {
  const [box, setBox] = useState<Box>();
  useLayoutEffect(() => {
    if (!open) {
      setBox(undefined);
      return;
    }
    setBox(current => {
      if (current) return current;
      const area = column.current?.firstElementChild;
      const rect =
        area instanceof HTMLElement && area.offsetWidth > 0
          ? area.getBoundingClientRect()
          : { top: 0, right: window.innerWidth };
      return keepInWindow({ ...SIZE, left: rect.right - SIZE.width - INSET.right, top: rect.top + INSET.top });
    });
  }, [open, column]);
  useEffect(() => {
    if (!open) return;
    const refit = () => setBox(current => current && keepInWindow(current));
    window.addEventListener('resize', refit);
    return () => window.removeEventListener('resize', refit);
  }, [open]);

  const drag = useRef<{ x: number; y: number; from: Box }>(undefined);
  const end = () => {
    drag.current = undefined;
  };
  const handle = (mode: 'move' | 'resize') => ({
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      if (!box || event.button !== 0) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      drag.current = { x: event.clientX, y: event.clientY, from: box };
    },
    onPointerMove: (event: PointerEvent<HTMLElement>) => {
      const start = drag.current;
      if (start) setBox(shifted(start.from, mode, event.clientX - start.x, event.clientY - start.y));
    },
    onPointerUp: end,
    onPointerCancel: end,
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      const step = ARROWS[event.key];
      if (!box || !step) return;
      event.preventDefault();
      setBox(shifted(box, mode, ...step));
    },
  });
  return { box, handle };
}

/**
 * The call: no call screen, a floating card over the chat at its top right with the agent's
 * avatar and a pill of speaker mute, microphone mute and a red End call. It can be moved and resized, and the chat
 * stays usable behind it. For now it is a preview (lib/call/preview.ts): a badge says calls are coming, and nothing
 * listens or speaks.
 */
export function CallCard({ column }: { column: RefObject<HTMLElement | null> }) {
  const snapshot = useCallPreview();
  const agentName = useAppState(state => state.agentName);
  const avatar = useAppState(state => state.settings.state?.avatar) ?? '/avatar.jpg';
  const { box, handle } = useCardBox(snapshot.open, column);
  if (!snapshot.open || !box) return null;
  return (
    <section
      aria-label={t('Call')}
      className="fixed z-40 overflow-hidden rounded-3xl border bg-muted shadow-xl"
      style={{ left: box.left, top: box.top, width: box.width, height: box.height }}
    >
      <img
        src={avatar}
        alt={agentName}
        draggable={false}
        className="absolute inset-0 size-full select-none object-cover"
      />
      <button
        type="button"
        aria-label={t('Move call controls')}
        title={t('Move call controls')}
        className="absolute inset-0 cursor-grab touch-none outline-none focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset active:cursor-grabbing"
        {...handle('move')}
      />
      <div
        role="status"
        aria-label={t('Call status')}
        className="pointer-events-none absolute inset-x-0 top-3 flex justify-center"
      >
        <span className="rounded-full bg-background/85 px-2.5 py-1 text-caption-1 shadow-md backdrop-blur">
          {t('Calls are coming soon')}
        </span>
      </div>
      <CallControls micMuted={snapshot.micMuted} speakerMuted={snapshot.speakerMuted} />
      <button
        type="button"
        aria-label={t('Resize call controls')}
        title={t('Resize call controls')}
        className="absolute bottom-0 left-0 size-5 cursor-nesw-resize touch-none outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
        {...handle('resize')}
      />
    </section>
  );
}

/** The pill at the bottom of the card: speaker mute, microphone mute and a red End call. */
function CallControls({ micMuted, speakerMuted }: { micMuted: boolean; speakerMuted: boolean }) {
  const muteSpeaker = speakerMuted ? t('Unmute call audio') : t('Mute call audio');
  const muteMic = micMuted ? t('Unmute') : t('Mute');
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center">
      <div className="pointer-events-auto flex items-center gap-1 rounded-full bg-background/85 p-1 shadow-md backdrop-blur">
        <Button
          variant="ghost"
          size="icon"
          className="rounded-full"
          aria-label={muteSpeaker}
          title={muteSpeaker}
          aria-pressed={speakerMuted}
          onClick={() => callPreview.setSpeakerMuted(!speakerMuted)}
        >
          {speakerMuted ? <VolumeX /> : <Volume2 />}
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="rounded-full"
          aria-label={muteMic}
          title={muteMic}
          aria-pressed={micMuted}
          onClick={() => callPreview.setMicMuted(!micMuted)}
        >
          {micMuted ? <MicOff /> : <Mic />}
        </Button>
        <Button
          variant="destructive"
          size="icon"
          className="rounded-full bg-destructive text-white hover:bg-destructive/90 dark:bg-destructive dark:hover:bg-destructive/90"
          aria-label={t('End call')}
          title={t('End call')}
          onClick={() => callPreview.hangUp()}
        >
          <PhoneOff />
        </Button>
      </div>
    </div>
  );
}
