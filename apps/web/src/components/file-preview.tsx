import type { WorkspaceAsset } from '@mose/protocol';
import { Download, ExternalLink, X } from 'lucide-react';
import { lazy, type ReactNode, Suspense, useEffect, useRef, useState } from 'react';
import { formatSize } from '@/lib/chat/attachments.ts';
import { t } from '@/lib/i18n.ts';
import { downloadMarkdownAsset, markdownAssetBlob } from '@/lib/markdown/resource.ts';
import { loadPreview, type PreviewModel } from '@/lib/preview/load-preview.ts';
import { headerIcon, note, PdfPages, Presentation, PreviewNotes, Sheets } from './file-preview-parts.tsx';
import { Button } from './ui/button';
import { DialogClose } from './ui/dialog';

const docx =
  'mx-auto max-w-[53rem] p-6 wrap-anywhere max-sm:p-3.5 [&_:is(h1,h2,h3)]:mt-4 [&_:is(h1,h2,h3)]:mb-2 [&_:is(h1,h2,h3)]:font-semibold [&_h1]:text-2xl [&_h2]:text-xl [&_h3]:text-lg [&_p]:my-2.5 [&_table]:w-full [&_table]:border-collapse [&_table]:text-[0.8125rem] [&_:is(td,th)]:border [&_:is(td,th)]:px-2.5 [&_:is(td,th)]:py-1.5 [&_:is(ul,ol)]:list-[revert] [&_:is(ul,ol)]:ps-6 [&_img]:h-auto [&_img]:max-w-full [&_a]:text-primary [&_a]:underline';

const Markdown = lazy(() => import('./message-markdown.tsx').then(module => ({ default: module.MarkdownContent })));

/** An Office file's layout preview: the host's PDF of it, opened here. */
export type RequestOfficePreview = (path: string, version?: string) => Promise<WorkspaceAsset>;

/** Says the text shown is only the file's first part. */
function Truncated({ size }: { size: number }) {
  return (
    <p className={note}>
      {t('Only the beginning of this {size} file is shown; download it to see all of it.', { size: formatSize(size) })}
    </p>
  );
}

function PreviewBody({
  source,
  model,
  controls,
}: {
  source: WorkspaceAsset;
  model: PreviewModel;
  controls: HTMLElement | null;
}) {
  if (model.type === 'large')
    return (
      <div className="flex flex-col items-start gap-3 p-4">
        <p>
          {t('This file is too large to preview ({size}). Download it to open it.', { size: formatSize(model.size) })}
        </p>
        <Button variant="outline" size="sm" onClick={() => downloadMarkdownAsset(source)}>
          <Download />
          {t('Download')}
        </Button>
      </div>
    );
  if (model.type === 'pdf') return <PdfPages document={model.document} controls={controls} />;
  if (model.type === 'sheets') return <Sheets sheets={model.sheets} />;
  if (model.type === 'pptx') return <Presentation model={model} />;
  if (model.type === 'docx')
    return (
      <>
        {/* biome-ignore lint/security/noDangerouslySetInnerHtml: model.html is sanitized with DOMPurify in loadPreview (readDocx) before it reaches here */}
        <article className={docx} dangerouslySetInnerHTML={{ __html: model.html }} />
        <PreviewNotes summary={t('Conversion notes')} notes={model.warnings} />
      </>
    );
  if (model.type === 'markdown')
    return (
      <>
        {model.truncated && <Truncated size={model.size} />}
        <Suspense fallback={<span role="status">{t('Opening Markdown…')}</span>}>
          <Markdown text={model.text} basePath={model.path} className="p-4" />
        </Suspense>
      </>
    );
  return (
    <>
      {model.truncated && <Truncated size={model.size} />}
      <pre className="wrap-anywhere whitespace-pre-wrap p-4">{model.text}</pre>
    </>
  );
}

/**
 * Opens the file in a browser tab of its own (its built-in PDF viewer: download, print, full screen). The page's URL
 * is a blob made here; it is released after a minute, long after the tab has read it.
 */
function openInNewTab(source: WorkspaceAsset) {
  const url = URL.createObjectURL(markdownAssetBlob({ ...source, mime: 'application/pdf' }));
  const link = document.createElement('a');
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/**
 * The one header row of a file-preview dialog: the title, any actions, and the close button. Used both by
 * FilePreview and by the dialog while the file is still being fetched, so the row does not move once it arrives.
 */
export function PreviewHeader({ title, children }: { title: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex h-12 shrink-0 items-center gap-0.5 border-b ps-4 pe-2">
      {title}
      {children}
      <DialogClose render={<Button variant="ghost" size="icon-sm" className={headerIcon} aria-label={t('Close')} />}>
        <X />
      </DialogClose>
    </div>
  );
}

/** `load`'s model while `deps` hold; a PDF is closed when it is replaced or the preview closes. */
function useModel(load: (() => Promise<PreviewModel>) | undefined, onError: (cause: unknown) => void, deps: unknown[]) {
  const [model, setModel] = useState<PreviewModel>();
  const [busy, setBusy] = useState(false);
  const loader = useRef(load);
  loader.current = load;
  const failed = useRef(onError);
  failed.current = onError;
  useEffect(() => {
    let active = true,
      loaded: PreviewModel | undefined;
    setModel(undefined);
    const run = loader.current;
    setBusy(Boolean(run));
    if (!run) return;
    void run()
      .then(result => {
        loaded = result;
        if (active) setModel(result);
        else if (result.type === 'pdf') void result.dispose();
      })
      .catch(cause => {
        if (active) failed.current(cause);
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
      if (loaded?.type === 'pdf') void loaded.dispose();
    };
  }, [...deps]);
  return [model, busy] as const;
}

/** The Office layout preview's state line: preparing, or why it is not there with a Retry. */
function OfficeNotes({ busy, error, onRetry }: { busy: boolean; error: string; onRetry(): void }) {
  return (
    <>
      {busy && (
        <p className={note} role="status">
          {t('Preparing the layout preview; you can read the current content meanwhile.')}
        </p>
      )}
      {error && (
        <p className={note}>
          <span>{error}</span>{' '}
          <button type="button" onClick={onRetry}>
            {t('Retry the layout preview')}
          </button>
        </p>
      )}
    </>
  );
}

/**
 * A workspace file in its dialog: one header (title, layout toggle for Office files, download, close) and the
 * preview filling the rest. A PDF keeps its page bar fixed and scrolls only the page.
 */
export function FilePreview({
  source,
  title,
  requestOfficePreview,
}: {
  source: WorkspaceAsset;
  /** The dialog's DialogTitle, shown in the header row. */
  title: ReactNode;
  requestOfficePreview?: RequestOfficePreview | undefined;
}) {
  const [error, setError] = useState(''),
    [attempt, setAttempt] = useState(0);
  const [officeError, setOfficeError] = useState(''),
    [officeMode, setOfficeMode] = useState<'pdf' | 'native'>('pdf'),
    [officeAttempt, setOfficeAttempt] = useState(0);
  // Where a PDF puts its page and zoom controls: a slot in the header row.
  const [controls, setControls] = useState<HTMLElement | null>(null);
  const pdf = source.mime === 'application/pdf' || /\.pdf$/i.test(source.name);
  const office = /\.(?:docx|xlsx|pptx)$/i.test(source.name);
  const [model] = useModel(
    () => {
      setError('');
      return loadPreview(source);
    },
    cause => setError(cause instanceof Error ? cause.message : t('Cannot preview this file')),
    [source, attempt],
  );
  const [officePdf, officeBusy] = useModel(
    office && requestOfficePreview
      ? () => {
          setOfficeError('');
          setOfficeMode('pdf');
          return requestOfficePreview(source.path, source.version).then(loadPreview);
        }
      : undefined,
    () => setOfficeError(t('The high-fidelity preview is unavailable; showing the native preview.')),
    [source, attempt, office, officeAttempt],
  );
  const displayed = officeMode === 'pdf' && officePdf ? officePdf : model;
  const content = () => {
    if (displayed) return <PreviewBody source={source} model={displayed} controls={controls} />;
    if (error)
      return (
        <p role="alert" className="p-4">
          {error}{' '}
          <button type="button" onClick={() => setAttempt(value => value + 1)}>
            {t('Reload')}
          </button>
        </p>
      );
    return (
      <p role="status" className="p-4">
        {t('Reading {name}…', { name: source.name })}
      </p>
    );
  };
  return (
    <div
      className="flex min-h-0 min-w-0 max-w-full flex-1 flex-col text-sm"
      data-file-preview={source.name.split('.').at(-1)?.toLowerCase()}
    >
      <PreviewHeader title={title}>
        <div ref={setControls} className="flex items-center empty:hidden" />
        {officePdf && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => setOfficeMode(value => (value === 'pdf' ? 'native' : 'pdf'))}
          >
            {officeMode === 'pdf' ? t('Native preview') : t('Layout preview')}
          </Button>
        )}
        {pdf && (
          <Button
            variant="ghost"
            size="icon-sm"
            className={headerIcon}
            aria-label={t('Open {name} in a new tab', { name: source.name })}
            title={t('Open in a new tab')}
            onClick={() => openInNewTab(source)}
          >
            <ExternalLink />
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon-sm"
          className={headerIcon}
          title={t('Download')}
          aria-label={t('Download original {name}', { name: source.name })}
          onClick={() => downloadMarkdownAsset(source)}
        >
          <Download />
        </Button>
      </PreviewHeader>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-auto">
        <OfficeNotes busy={officeBusy} error={officeError} onRetry={() => setOfficeAttempt(value => value + 1)} />
        {content()}
      </div>
    </div>
  );
}
