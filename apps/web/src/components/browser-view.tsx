import { type PointerEvent, useEffect, useRef, useSyncExternalStore } from 'react';
import { useServices } from '@/lib/connection/context.ts';
import { t } from '@/lib/i18n.ts';
import { cn } from '@/lib/utils.ts';

/** The box's browser over noVNC: view only while the agent holds it; mouse and keyboard go to it during takeover. */
export function BrowserView({ userControls }: { userControls: boolean }) {
  const screen = useServices().screen!;
  const ref = useRef<HTMLDivElement>(null);
  const state = useSyncExternalStore(screen.subscribe, screen.getState);

  useEffect(() => {
    const release = screen.acquire();
    const park = screen.place(ref.current!);
    return () => {
      park();
      release();
    };
  }, [screen]);
  useEffect(() => screen.setControl(userControls), [screen, userControls]);
  // A paste into the focused view types the text in the browser: the way to enter text an input method composes.
  useEffect(() => {
    if (!userControls) return;
    const paste = (event: ClipboardEvent) => {
      if (!screen.focused()) return;
      const text = event.clipboardData?.getData('text');
      if (!text) return;
      event.preventDefault();
      screen.typeText(text);
    };
    document.addEventListener('paste', paste);
    return () => document.removeEventListener('paste', paste);
  }, [screen, userControls]);

  // While the agent holds the browser, noVNC shows the box's own cursor, which is invisible: a dot follows the
  // pointer instead, moved straight on the element so it costs no render.
  const dot = useRef<HTMLDivElement>(null);
  const follow = (event: PointerEvent<HTMLDivElement>) => {
    if (userControls || !dot.current) return;
    const box = event.currentTarget.getBoundingClientRect();
    dot.current.style.transform = `translate(${event.clientX - box.left}px, ${event.clientY - box.top}px)`;
    dot.current.style.opacity = '1';
  };
  const hide = () => {
    if (dot.current) dot.current.style.opacity = '0';
  };

  return (
    <div
      className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-black"
      onPointerMove={follow}
      onPointerLeave={hide}
    >
      <div
        ref={ref}
        role="img"
        aria-label={t('Live browser view')}
        className={cn('size-full border-2', userControls ? 'border-warning' : 'border-transparent')}
      />
      {!userControls && (
        <div
          ref={dot}
          aria-hidden="true"
          className="pointer-events-none absolute top-0 left-0 -mt-1 -ml-1 size-2 rounded-full bg-neutral-400 opacity-0 shadow-[0_1px_3px_rgb(0_0_0/0.5)]"
        />
      )}
      {state !== 'connected' && (
        <p className="absolute text-subheadline text-white/70">
          {state === 'failed' ? t('The browser view is reconnecting…') : t('Connecting to the browser…')}
        </p>
      )}
    </div>
  );
}
