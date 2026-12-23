import { Check, Copy, Download, Maximize2, Minus, Plus, RotateCcw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { CustomRendererProps } from 'streamdown';
import { copyText } from '@/lib/clipboard.ts';
import { t } from '@/lib/i18n.ts';
import { cn } from '@/lib/utils';
import type { DiagramReply, DiagramRequest } from '../mermaid-frame.ts';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './ui/dialog.tsx';

/** One hidden sandboxed frame renders every diagram on the page (see mermaid-frame.ts). */
class DiagramRenderer {
  #frame?: HTMLIFrameElement;
  #ready?: Promise<void>;
  #pending = new Map<string, (reply: DiagramReply) => void>();
  #next = 0;

  #start(): Promise<void> {
    if (this.#ready) return this.#ready;
    const frame = document.createElement('iframe');
    frame.sandbox.add('allow-scripts');
    frame.src = '/mermaid-frame.html';
    frame.title = 'diagram renderer';
    frame.hidden = true;
    this.#frame = frame;
    this.#ready = new Promise(resolve => {
      window.addEventListener('message', event => {
        if (event.source !== frame.contentWindow) return;
        const data = event.data as DiagramReply | { ready: true };
        if ('ready' in data) {
          resolve();
          return;
        }
        this.#pending.get(data.id)?.(data);
        this.#pending.delete(data.id);
      });
    });
    document.body.append(frame);
    return this.#ready;
  }

  async render(source: string, dark: boolean): Promise<string> {
    await this.#start();
    const id = String(++this.#next);
    const reply = await new Promise<DiagramReply>(resolve => {
      this.#pending.set(id, resolve);
      this.#frame!.contentWindow!.postMessage({ id, source, dark } satisfies DiagramRequest, '*');
    });
    if ('error' in reply) throw new Error(reply.error);
    return reply.svg;
  }
}

let renderer: DiagramRenderer | undefined;
const ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];

function save(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob),
    link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const tool =
  'grid size-7 cursor-pointer place-items-center rounded-md bg-background text-foreground disabled:cursor-default disabled:opacity-40 [&_svg]:size-3.5';
const figure = 'mermaid-diagram relative m-0 rounded-xl bg-muted';

function ZoomableImage({ src, label, fill = false }: { src: string; label: string; fill?: boolean }) {
  const [step, setStep] = useState(ZOOM_STEPS.indexOf(1));
  const image = useRef<HTMLImageElement>(null);
  // Applied through the CSSOM; the page CSP rejects inline style attributes.
  useEffect(() => {
    if (image.current) image.current.style.transform = `scale(${ZOOM_STEPS[step]})`;
  }, [step]);
  return (
    <div className={cn('relative overflow-auto p-4 text-center', fill ? 'h-full' : 'max-h-130')}>
      <img
        ref={image}
        className="inline-block max-w-full origin-top transition-transform duration-150 ease-out motion-reduce:transition-none"
        src={src}
        alt={label}
        draggable={false}
      />
      {/* biome-ignore lint/a11y/useSemanticElements: a toolbar of zoom buttons, not a form; fieldset would add form semantics and UA styles */}
      <div className="sticky bottom-0 float-right inline-flex gap-0.5" role="group" aria-label={t('Zoom')}>
        <button
          type="button"
          className={tool}
          aria-label={t('Zoom out')}
          disabled={step === 0}
          onClick={() => setStep(step - 1)}
        >
          <Minus aria-hidden />
        </button>
        <button
          type="button"
          className={tool}
          aria-label={t('Reset zoom')}
          onClick={() => setStep(ZOOM_STEPS.indexOf(1))}
        >
          <RotateCcw aria-hidden />
        </button>
        <button
          type="button"
          className={tool}
          aria-label={t('Zoom in')}
          disabled={step === ZOOM_STEPS.length - 1}
          onClick={() => setStep(step + 1)}
        >
          <Plus aria-hidden />
        </button>
      </div>
    </div>
  );
}

export function MermaidDiagram({ code, isIncomplete }: CustomRendererProps) {
  const [svg, setSvg] = useState<string>();
  const [error, setError] = useState<string>();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    // While the fence is still streaming the source is not a diagram yet; wait.
    if (isIncomplete || !code.trim()) return;
    let live = true;
    renderer ??= new DiagramRenderer();
    renderer.render(code, document.documentElement.classList.contains('dark')).then(
      result => {
        if (live) {
          setSvg(result);
          setError(undefined);
        }
      },
      (reason: unknown) => {
        if (live) setError(reason instanceof Error ? reason.message : String(reason));
      },
    );
    return () => {
      live = false;
    };
  }, [code, isIncomplete]);

  if (error)
    return (
      <figure className={figure}>
        <figcaption className="px-3 pt-2 text-destructive text-sm">
          {t('The diagram cannot be rendered: {error}', { error })}
        </figcaption>
        <pre className="overflow-x-auto px-3 pt-2 pb-3">
          <code>{code}</code>
        </pre>
      </figure>
    );
  if (!svg)
    return (
      <figure className={figure}>
        <div className="grid min-h-40 place-items-center text-muted-foreground text-sm" role="status">
          {t('Drawing the diagram…')}
        </div>
      </figure>
    );
  const src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  const copy = () => {
    void copyText(code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };
  return (
    <figure className={figure}>
      <div className="absolute top-1.5 right-1.5 z-1 flex gap-0.5">
        <button type="button" className={tool} aria-label={t('Copy diagram source')} onClick={copy}>
          {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
        </button>
        <button
          type="button"
          className={tool}
          aria-label={t('Download SVG')}
          onClick={() => save(new Blob([svg], { type: 'image/svg+xml' }), 'diagram.svg')}
        >
          <Download aria-hidden />
        </button>
        <button type="button" className={tool} aria-label={t('View full screen')} onClick={() => setOpen(true)}>
          <Maximize2 aria-hidden />
        </button>
      </div>
      <ZoomableImage src={src} label={t('Mermaid diagram')} />
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="h-[92vh] w-[96vw] max-w-none sm:max-w-none">
          <DialogTitle className="sr-only">{t('Diagram')}</DialogTitle>
          <DialogDescription className="sr-only">{t('Zoomable diagram view')}</DialogDescription>
          <ZoomableImage src={src} label={t('Mermaid diagram')} fill />
        </DialogContent>
      </Dialog>
    </figure>
  );
}
