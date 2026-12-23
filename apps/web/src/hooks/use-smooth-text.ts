import { useEffect, useRef, useState } from 'react';

/** Updates per second while catching up, and how many updates a backlog is spread over at most. */
const FRAME_MS = 33;
const CATCH_UP_FRAMES = 30;

/**
 * Reveals a streamed reply at an even pace, a few characters at a time, instead of in network-sized jumps.
 * Text that is already there when the message first shows (history, a finished reply) appears at once; a reply that
 * finishes while the reveal is behind keeps revealing until it has caught up, within about a second.
 */
export function useSmoothText(text: string, streaming: boolean): string {
  const [shown, setShown] = useState(() => (streaming ? 0 : text.length));
  const length = useRef(text.length);
  length.current = text.length;
  const behind = shown < text.length;

  useEffect(() => {
    if (!behind) return;
    let last = 0;
    let frame = requestAnimationFrame(function tick(now) {
      if (now - last >= FRAME_MS) {
        last = now;
        setShown(current => {
          const backlog = length.current - current;
          return backlog <= 0 ? current : current + Math.max(2, Math.ceil(backlog / CATCH_UP_FRAMES));
        });
      }
      frame = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(frame);
  }, [behind]);

  let end = Math.min(shown, text.length);
  // Never cut a character made of two UTF-16 units (emoji, rare CJK) in half.
  if (end > 0 && end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end++;
  return text.slice(0, end);
}
