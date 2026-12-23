import { type KeyboardEvent, type PointerEvent, useCallback, useRef, useState } from 'react';
import { useSidebar } from '@/components/ui/sidebar';
import { t } from '@/lib/i18n.ts';
import { cn } from '@/lib/utils';

/** How far (px) the pointer moves before a press on the edge is a drag rather than a click. */
const DRAG_SLOP = 4;
/** Dragged this close (px) to the column's left side, the edge folds the column away instead of narrowing it. */
const COLLAPSE_AT = 36;

interface ResizeEdgeProps {
  width: number;
  min: number;
  max: number;
  label: string;
  /** The element whose width variable follows the pointer while dragging. */
  target(edge: HTMLElement): HTMLElement | null;
  /** Shows a width while dragging, without keeping it. */
  preview(target: HTMLElement, width: number): void;
  onWidth(width: number): void;
  onFold(): void;
  className?: string;
}

/**
 * A column's right edge: drag it to resize the column within its range, drag it almost all the way left or
 * click it to fold the column away; arrow keys resize it too.
 */
export function ResizeEdge({ width, min, max, label, target, preview, onWidth, onFold, className }: ResizeEdgeProps) {
  const drag = useRef<{ x: number; from: number; moved: boolean; target: HTMLElement }>(null);
  const within = (value: number) => Math.round(Math.min(max, Math.max(min, value)));

  // While dragging, the target's width variable follows the pointer; the state is set once, on release, and puts the
  // same variable back.
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const element = target(event.currentTarget);
    if (!element) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { x: event.clientX, from: width, moved: false, target: element };
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    if (!state) return;
    if (!state.moved && Math.abs(event.clientX - state.x) < DRAG_SLOP) return;
    state.moved = true;
    preview(state.target, within(state.from + event.clientX - state.x));
  };
  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    if (!state) return;
    drag.current = null;
    const raw = state.from + event.clientX - state.x;
    const folds = !state.moved || raw < COLLAPSE_AT;
    preview(state.target, folds ? state.from : within(raw));
    if (folds) onFold();
    else onWidth(within(raw));
  };
  const onPointerCancel = () => {
    if (drag.current) preview(drag.current.target, drag.current.from);
    drag.current = null;
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === 'ArrowRight' ? 16 : event.key === 'ArrowLeft' ? -16 : 0;
    if (!step) return;
    event.preventDefault();
    onWidth(within(width + step));
  };

  return (
    // biome-ignore lint/a11y/useSemanticElements: a focusable separator is how a resizable pane's edge is announced; <hr> cannot take focus
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={width}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onKeyDown={onKeyDown}
      className={cn(
        'group/edge absolute inset-y-0 right-0 z-20 w-4 cursor-e-resize touch-none select-none outline-none',
        // The column's 1px border is the line; hovered or focused, it brightens in the middle.
        'after:pointer-events-none after:absolute after:inset-y-0 after:right-0 after:w-px',
        'hover:after:bg-linear-to-b hover:after:from-transparent hover:after:via-sidebar-foreground/40 hover:after:to-transparent',
        'focus-visible:after:bg-linear-to-b focus-visible:after:from-transparent focus-visible:after:via-sidebar-ring focus-visible:after:to-transparent',
        className,
      )}
    />
  );
}

/** The chat's width beside the open browser, remembered in this browser. */
export const SPLIT_SIDE = { min: 320, max: 560, initial: 420, key: 'mose-split-width' } as const;

export function useSplitWidth() {
  const [width, setWidth] = useState(() => {
    try {
      const saved = Number(localStorage.getItem(SPLIT_SIDE.key));
      return saved ? Math.min(SPLIT_SIDE.max, Math.max(SPLIT_SIDE.min, saved)) : SPLIT_SIDE.initial;
    } catch {
      return SPLIT_SIDE.initial;
    }
  });
  const save = useCallback((next: number) => {
    setWidth(next);
    try {
      localStorage.setItem(SPLIT_SIDE.key, String(next));
    } catch {}
  }, []);
  return [width, save] as const;
}

/** The conversation list's width (240 to 420, opening at its narrowest), remembered in this browser. */
export const LIST_WIDTH = { min: 240, max: 420, key: 'mose-list-width' } as const;

const clampList = (width: number) => Math.round(Math.min(LIST_WIDTH.max, Math.max(LIST_WIDTH.min, width)));

export function useListWidth() {
  const [width, setWidth] = useState(() => {
    try {
      const saved = Number(localStorage.getItem(LIST_WIDTH.key));
      return saved ? clampList(saved) : LIST_WIDTH.min;
    } catch {
      return LIST_WIDTH.min;
    }
  });
  const save = useCallback((next: number) => {
    const value = clampList(next);
    setWidth(value);
    try {
      localStorage.setItem(LIST_WIDTH.key, String(value));
    } catch {}
  }, []);
  return [width, save] as const;
}

/** The left sidebar's whole width with the list this wide: the rail, then the list with the rail's 1px line counted in
 * it, so a 240px list holds its own line. */
export const sidebarWidth = (list: number) => `calc(var(--sidebar-width-icon) + ${list}px)`;

/** The list's right edge (ResizeEdge). A folded list has no edge: the Chats pill brings it back. */
export function ListEdge({ width, onWidth }: { width: number; onWidth(width: number): void }) {
  const { open, setOpen } = useSidebar();
  if (!open) return null;
  return (
    <ResizeEdge
      width={width}
      min={LIST_WIDTH.min}
      max={LIST_WIDTH.max}
      label={t('Resize conversation list')}
      target={edge => edge.closest<HTMLElement>('[data-slot=sidebar-wrapper]')}
      preview={(wrapper, list) => wrapper.style.setProperty('--sidebar-width', sidebarWidth(list))}
      onWidth={onWidth}
      onFold={() => setOpen(false)}
    />
  );
}
