import { type RefObject, useEffect, useRef, useState } from 'react';
import { t } from '@/lib/i18n.ts';
import { writeArtifactFrame } from '@/lib/preview/artifact-content.ts';
import { cn } from '@/lib/utils';

interface Props {
  html: string;
  title: string;
  thumbnail?: boolean;
  scrollable?: boolean;
  editing?: boolean;
  selectedText?: number | undefined;
  onEdit?: ((index: number, text: string) => void) | undefined;
  onNavigate?: ((direction: number) => void) | undefined;
}

interface FrameHandlers {
  edit: RefObject<Props['onEdit']>;
  navigate: RefObject<Props['onNavigate']>;
  editingNow: RefObject<boolean>;
}

/** A swipe across the page: -1 or 1 to turn it, 0 for a tap or a vertical scroll. */
function swipe(start: { x: number; y: number } | undefined, point: Touch | undefined): number {
  if (!start || !point) return 0;
  if (Math.abs(point.clientX - start.x) <= 45 || Math.abs(point.clientY - start.y) >= 80) return 0;
  return point.clientX < start.x ? 1 : -1;
}

/** The frame's text edits, arrow keys and swipes reach the parent; forms never submit. Returns the cleanup. */
function listen(doc: Document, { edit, navigate, editingNow }: FrameHandlers, scrollable: boolean): () => void {
  // Static forms remain useful controls but cannot submit or navigate.
  const submit = (event: Event) => event.preventDefault();
  const input = (event: Event) => {
    const target = event.target as HTMLElement | null;
    const text = target?.closest<HTMLElement>('[data-artifact-text]');
    if (text?.isContentEditable) edit.current?.(Number(text.dataset.artifactText), text.innerText);
  };
  const keydown = (event: KeyboardEvent) => {
    const target = event.target as HTMLElement | null;
    if (target?.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target?.tagName ?? '')) return;
    if (!scrollable && ['ArrowLeft', 'ArrowRight'].includes(event.key)) {
      event.preventDefault();
      navigate.current?.(event.key === 'ArrowRight' ? 1 : -1);
    }
  };
  let touch: { x: number; y: number } | undefined;
  const touchstart = (event: TouchEvent) => {
    const point = event.changedTouches[0];
    if (point) touch = { x: point.clientX, y: point.clientY };
  };
  const touchend = (event: TouchEvent) => {
    const direction = scrollable || editingNow.current ? 0 : swipe(touch, event.changedTouches[0]);
    if (direction) navigate.current?.(direction);
    touch = undefined;
  };
  doc.addEventListener('submit', submit);
  doc.addEventListener('input', input);
  doc.addEventListener('keydown', keydown);
  doc.addEventListener('touchstart', touchstart, { passive: true });
  doc.addEventListener('touchend', touchend, { passive: true });
  return () => {
    doc.removeEventListener('submit', submit);
    doc.removeEventListener('input', input);
    doc.removeEventListener('keydown', keydown);
    doc.removeEventListener('touchstart', touchstart);
    doc.removeEventListener('touchend', touchend);
  };
}

/** Turns the page's marked text into text boxes while editing (focusing the selected one), and back. */
function markEditable(doc: Document, editing: boolean, selectedText: number | undefined) {
  doc.body.toggleAttribute('data-artifact-editable', editing);
  for (const element of doc.querySelectorAll<HTMLElement>('[data-artifact-text]')) {
    element.contentEditable = editing ? 'plaintext-only' : 'false';
    if (editing) {
      element.setAttribute('role', 'textbox');
      element.setAttribute('aria-label', t('Text {number}', { number: Number(element.dataset.artifactText) + 1 }));
    } else {
      element.removeAttribute('role');
      element.removeAttribute('aria-label');
    }
  }
  if (editing)
    doc
      .querySelector<HTMLElement>(
        selectedText === undefined ? '[data-artifact-text]' : `[data-artifact-text="${selectedText}"]`,
      )
      ?.focus();
}

/** Scripts are forbidden by this frame's own HTTP policy. The parent attaches
 * only its text-edit handlers; arbitrary HTML never executes in the app realm. */
export function ArtifactFrame({
  html,
  title,
  thumbnail = false,
  scrollable = false,
  editing = false,
  selectedText,
  onEdit,
  onNavigate,
}: Props) {
  const container = useRef<HTMLDivElement>(null),
    iframe = useRef<HTMLIFrameElement>(null);
  const [loaded, setLoaded] = useState(false),
    [scale, setScale] = useState(1);
  const edit = useRef(onEdit),
    navigate = useRef(onNavigate),
    editingNow = useRef(editing);
  edit.current = onEdit;
  navigate.current = onNavigate;
  editingNow.current = editing;
  useEffect(() => {
    if (!container.current) return;
    const element = container.current;
    const update = () => setScale(element.clientWidth / 1280);
    const observer = new ResizeObserver(update);
    observer.observe(element);
    update();
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!loaded || !iframe.current || !html) return;
    return listen(writeArtifactFrame(iframe.current, html), { edit, navigate, editingNow }, scrollable);
  }, [html, loaded, scrollable]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: html is listed so editing state is reapplied to each newly loaded document
  useEffect(() => {
    const doc = iframe.current?.contentDocument;
    if (!loaded || !doc?.body) return;
    markEditable(doc, editing, selectedText);
  }, [editing, selectedText, html, loaded]);
  return (
    <div
      ref={container}
      className={cn(
        'relative aspect-video w-full overflow-hidden bg-white',
        thumbnail ? 'pointer-events-none' : 'rounded-lg',
        scrollable ? 'touch-none' : 'touch-pan-y',
      )}
    >
      <iframe
        ref={iframe}
        src="/artifact-frame.html"
        sandbox="allow-same-origin"
        title={title}
        tabIndex={thumbnail ? -1 : 0}
        aria-hidden={thumbnail || undefined}
        className="absolute top-0 left-0 h-180 w-320 origin-top-left border-0 bg-white"
        style={{ transform: `scale(${scale})` }}
        onLoad={() => setLoaded(true)}
      />
    </div>
  );
}

/** User scripts execute only in an opaque origin. This one-shot handshake has
 * no command channel and never exposes the app's token or parent DOM. */
export function InteractiveArtifactFrame({ html, title }: { html: string; title: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let initialized = false;
    const initialize = (event: MessageEvent) => {
      if (
        initialized ||
        event.origin !== 'null' ||
        event.source !== frame.current?.contentWindow ||
        event.data?.type !== 'artifact.ready' ||
        typeof event.data.challenge !== 'string' ||
        !/^[a-f\d-]{36}$/i.test(event.data.challenge)
      )
        return;
      initialized = true;
      frame.current.contentWindow?.postMessage(
        { type: 'artifact.initialize', challenge: event.data.challenge, html },
        '*',
      );
      setReady(true);
    };
    addEventListener('message', initialize);
    return () => removeEventListener('message', initialize);
  }, [html]);
  return (
    <div className="relative h-[70vh] min-h-96 overflow-hidden rounded-lg bg-white sm:min-h-128">
      {!ready && (
        <span role="status" className="absolute inset-4 text-neutral-700 text-sm">
          {t('Opening the interactive preview…')}
        </span>
      )}
      <iframe
        ref={frame}
        title={title}
        src="/artifact-interactive.html"
        sandbox="allow-scripts"
        className="size-full border-0 bg-white"
      />
    </div>
  );
}
