// The bodies of a file preview (file-preview.tsx): a PDF's pages, a workbook's sheets, a PowerPoint file's slides.
import { ChevronLeft, ChevronRight, ZoomIn, ZoomOut } from 'lucide-react';
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist';
import { type Dispatch, type SetStateAction, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { t } from '@/lib/i18n.ts';
import { columnName, type PreviewSheet } from '@/lib/preview/file-preview-data.ts';
import type { PreviewModel } from '@/lib/preview/load-preview.ts';
import { cn } from '@/lib/utils';
import { ArtifactFrame } from './artifact-frame.tsx';
import { Button } from './ui/button';

export const toolbar =
  'flex flex-wrap items-center gap-2 border-b px-3 py-2 text-xs max-sm:gap-1.5 max-sm:p-1.5 [&>strong]:min-w-0 [&>strong]:flex-1 [&>strong]:truncate';
export const note = 'px-3.5 py-2.5 text-xs text-muted-foreground';
/** One of the small controls in the preview header: a ghost icon button. */
export const headerIcon = 'text-muted-foreground hover:text-foreground';
const cell =
  '[&_:is(td,th)]:max-w-80 [&_:is(td,th)]:min-w-20 [&_:is(td,th)]:border-r [&_:is(td,th)]:border-b [&_:is(td,th)]:px-2 [&_:is(td,th)]:py-1 [&_:is(td,th)]:text-left [&_:is(td,th)]:align-top [&_:is(td,th)]:whitespace-pre-wrap [&_:is(td,th)]:wrap-anywhere';
const header =
  '[&_th]:sticky [&_th]:top-0 [&_th]:z-1 [&_th]:bg-muted [&_th]:font-medium [&_th:first-child]:left-0 [&_th:first-child]:min-w-10 [&_th:first-child]:text-center';

/** Draws `page` of the PDF on the canvas, fitted to `width` and zoomed; returns the cleanup (it cancels the draw). */
function drawPage(
  document: PDFDocumentProxy,
  page: number,
  zoom: number,
  width: number,
  canvas: HTMLCanvasElement | null,
  fail: (message: string) => void,
): () => void {
  let active = true,
    task: RenderTask | undefined;
  void document
    .getPage(page)
    .then(async source => {
      if (!active || !canvas) return;
      const original = source.getViewport({ scale: 1 });
      const displayScale = (width / original.width) * zoom;
      const display = source.getViewport({ scale: displayScale });
      const pixels = Math.min(window.devicePixelRatio || 1, 2, 4000 / display.width, 6000 / display.height);
      const viewport = source.getViewport({ scale: displayScale * pixels });
      const context = canvas.getContext('2d');
      if (!context) throw new Error(t('The browser cannot draw the PDF'));
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      canvas.style.width = `${display.width}px`;
      canvas.style.height = `${display.height}px`;
      task = source.render({ canvas, canvasContext: context, viewport });
      await task.promise;
    })
    .catch(cause => {
      if (active && cause?.name !== 'RenderingCancelledException')
        fail(cause instanceof Error ? cause.message : t('The PDF page cannot be displayed'));
    });
  return () => {
    active = false;
    task?.cancel();
  };
}

type Setter = Dispatch<SetStateAction<number>>;

/** A PDF's page buttons (only with more than one page) and zoom (not on a phone), for the dialog's header row. */
function PdfControls({
  page,
  pages,
  zoom,
  setPage,
  setZoom,
}: Record<'page' | 'pages' | 'zoom', number> & {
  setPage: Setter;
  setZoom: Setter;
}) {
  return (
    <>
      {pages > 1 && (
        <>
          <Button
            variant="ghost"
            size="icon-sm"
            className={headerIcon}
            aria-label={t('Previous PDF page')}
            disabled={page === 1}
            onClick={() => setPage(value => value - 1)}
          >
            <ChevronLeft />
          </Button>
          <span className="text-muted-foreground text-xs tabular-nums" aria-live="polite">
            {page} / {pages}
          </span>
          <Button
            variant="ghost"
            size="icon-sm"
            className={headerIcon}
            aria-label={t('Next PDF page')}
            disabled={page === pages}
            onClick={() => setPage(value => value + 1)}
          >
            <ChevronRight />
          </Button>
        </>
      )}
      <span className="flex items-center max-sm:hidden">
        <Button
          variant="ghost"
          size="icon-sm"
          className={headerIcon}
          aria-label={t('Zoom out PDF')}
          disabled={zoom <= 0.5}
          onClick={() => setZoom(value => Math.max(0.5, value - 0.25))}
        >
          <ZoomOut />
        </Button>
        <button
          type="button"
          className="w-10 text-center text-muted-foreground text-xs tabular-nums hover:text-foreground"
          aria-label={t('Fit page width')}
          title={t('Fit page width')}
          onClick={() => setZoom(1)}
        >
          {Math.round(zoom * 100)}%
        </button>
        <Button
          variant="ghost"
          size="icon-sm"
          className={headerIcon}
          aria-label={t('Zoom in PDF')}
          disabled={zoom >= 2}
          onClick={() => setZoom(value => Math.min(2, value + 0.25))}
        >
          <ZoomIn />
        </Button>
      </span>
    </>
  );
}

/**
 * A PDF one page at a time, fitted to the width, on a grey stage that fills the dialog. Its page and zoom controls
 * sit in the dialog's header row (`controls`), so there is no second bar; a one-page PDF shows no page buttons, and a
 * phone shows no zoom.
 */
export function PdfPages({ document, controls }: { document: PDFDocumentProxy; controls: HTMLElement | null }) {
  const canvas = useRef<HTMLCanvasElement>(null),
    stage = useRef<HTMLDivElement>(null);
  const [availableWidth, setAvailableWidth] = useState(0);
  const [page, setPage] = useState(1),
    [zoom, setZoom] = useState(1),
    [error, setError] = useState('');
  useEffect(() => {
    const element = stage.current;
    if (!element) return;
    const measure = () => setAvailableWidth(Math.max(1, element.clientWidth - 24));
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!availableWidth) return;
    setError('');
    return drawPage(document, page, zoom, availableWidth, canvas.current, setError);
  }, [document, page, zoom, availableWidth]);
  const bar = <PdfControls page={page} pages={document.numPages} zoom={zoom} setPage={setPage} setZoom={setZoom} />;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {controls && createPortal(bar, controls)}
      {error && (
        <p role="alert" className="p-4">
          {error}
        </p>
      )}
      <div
        ref={stage}
        className="min-h-0 flex-1 overflow-auto bg-muted p-3 text-center [&>canvas]:inline-block [&>canvas]:max-w-none [&>canvas]:bg-white [&>canvas]:shadow-md"
      >
        <canvas ref={canvas} aria-label={t('PDF page {page}', { page })} />
      </div>
    </div>
  );
}

/** One page (100 rows) of a sheet, with its row numbers and column letters; merged cells span. */
function SheetTable({ sheet, page }: { sheet: PreviewSheet; page: number }) {
  return (
    <table className={cn('min-w-full border-separate border-spacing-0 text-xs tabular-nums', cell, header)}>
      <thead>
        <tr>
          <th aria-label={t('Row number')} />
          {Array.from({ length: sheet.columns }, (_, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: columns are positional; the column index is the column identity
            <th key={index}>{columnName(index)}</th>
          ))}
        </tr>
      </thead>
      <tbody>
        {sheet.rows.slice(page * 100, (page + 1) * 100).map((row, y) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: rows are positional; the absolute row number is the row identity
          <tr key={page * 100 + y}>
            <th scope="row">{page * 100 + y + 1}</th>
            {Array.from({ length: sheet.columns }, (_, x) => {
              const value = row[x];
              if (value?.skip) return null;
              return (
                <td
                  // biome-ignore lint/suspicious/noArrayIndexKey: cells are positional; the column index is the cell identity
                  key={x}
                  rowSpan={value?.rowspan}
                  colSpan={value?.colspan}
                  style={{
                    fontWeight: value?.bold ? 600 : undefined,
                    color: value?.color,
                    background: value?.background,
                  }}
                >
                  {value?.text ?? ''}
                </td>
              );
            })}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function Sheets({ sheets }: { sheets: PreviewSheet[] }) {
  const [selected, setSelected] = useState(0),
    [page, setPage] = useState(0);
  const sheet = sheets[selected];
  if (!sheet) return <p>{t('The workbook has no sheets to display.')}</p>;
  const pageCount = Math.max(1, Math.ceil(sheet.rows.length / 100));
  return (
    <div>
      <div className="flex gap-0.5 overflow-auto border-b p-1.5" role="tablist" aria-label={t('Sheets')}>
        {sheets.map((value, index) => (
          <button
            type="button"
            role="tab"
            className="whitespace-nowrap rounded-md px-3 py-1.5 aria-selected:bg-accent aria-selected:font-semibold"
            aria-selected={index === selected}
            // biome-ignore lint/suspicious/noArrayIndexKey: sheets are selected by index and their order is fixed per workbook
            key={index}
            onClick={() => {
              setSelected(index);
              setPage(0);
            }}
          >
            {value.name}
          </button>
        ))}
      </div>
      <div className={toolbar}>
        <span>{t('{rows} rows · {columns} columns', { rows: sheet.totalRows, columns: sheet.columns })}</span>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t('Previous table page')}
          disabled={!page}
          onClick={() => setPage(value => value - 1)}
        >
          <ChevronLeft />
        </Button>
        <span>
          {page + 1} / {pageCount}
        </span>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t('Next table page')}
          disabled={page + 1 >= pageCount}
          onClick={() => setPage(value => value + 1)}
        >
          <ChevronRight />
        </Button>
      </div>
      {sheet.truncated && (
        <p className={note}>
          {t('The preview shows the first 5000 rows and 200 columns; the full content stays in the original file.')}
        </p>
      )}
      <div className="max-h-105 overflow-auto" role="tabpanel">
        <SheetTable sheet={sheet} page={page} />
      </div>
    </div>
  );
}

/** Notes under a preview (a conversion's or a reader's), folded. */
export function PreviewNotes({ summary, notes }: { summary: string; notes: string[] }) {
  if (!notes.length) return null;
  return (
    <details className={note}>
      <summary>{summary}</summary>
      {notes.map((text, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: notes are a fixed list of plain strings that may repeat
        <p key={index}>{text}</p>
      ))}
    </details>
  );
}

export function Presentation({ model }: { model: Extract<PreviewModel, { type: 'pptx' }> }) {
  const [current, setCurrent] = useState(0),
    page = model.pages[current];
  return (
    <div className="dark bg-background p-2.5 text-foreground">
      <div className={toolbar}>
        <Button
          variant="outline"
          size="icon-sm"
          aria-label={t('Previous PPTX slide')}
          disabled={!current}
          onClick={() => setCurrent(value => value - 1)}
        >
          <ChevronLeft />
        </Button>
        <span aria-live="polite">
          {current + 1} / {model.pages.length}
        </span>
        <Button
          variant="outline"
          size="icon-sm"
          aria-label={t('Next PPTX slide')}
          disabled={current + 1 >= model.pages.length}
          onClick={() => setCurrent(value => value + 1)}
        >
          <ChevronRight />
        </Button>
        <strong>{page?.title}</strong>
      </div>
      {page && (
        <ArtifactFrame
          html={page.html}
          title={t('PPTX slide {number}', { number: current + 1 })}
          onNavigate={direction =>
            setCurrent(value => Math.max(0, Math.min(model.pages.length - 1, value + direction)))
          }
        />
      )}
      {page?.notes && (
        <details className="px-1 py-2 text-sm">
          <summary className="cursor-pointer text-muted-foreground">{t('Speaker notes')}</summary>
          <p className="mt-1 whitespace-pre-wrap">{page.notes}</p>
        </details>
      )}
      <PreviewNotes summary={t('Preview notes')} notes={model.warnings} />
    </div>
  );
}
