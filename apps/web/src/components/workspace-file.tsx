// A workspace file opened from the page (a link in a reply, a Library entry, a file card): a deck, an HTML page, a
// picture or recording, or any other file in the file preview. The viewers and their readers load on first use.
import type { WorkspaceAsset } from '@mose/protocol';
import { Download, FileText, Presentation } from 'lucide-react';
import { lazy, type ReactNode, Suspense, useContext, useMemo, useRef, useState } from 'react';
import { AppContext } from '@/lib/connection/context.ts';
import { isUnavailable } from '@/lib/connection/domain.ts';
import { t } from '@/lib/i18n.ts';
import { downloadMarkdownAsset, workspaceReference } from '@/lib/markdown/resource.ts';
import { isDeckFile } from '@/lib/preview/deck.ts';
import { cn } from '@/lib/utils';
import { NotConnected } from './not-connected.tsx';
import { Button } from './ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './ui/dialog';

const FilePreview = lazy(() => import('./file-preview.tsx').then(module => ({ default: module.FilePreview })));
const PreviewHeader = lazy(() => import('./file-preview.tsx').then(module => ({ default: module.PreviewHeader })));
const ArtifactPreview = lazy(() =>
  import('./artifact-preview.tsx').then(module => ({ default: module.ArtifactPreview })),
);
const DeckPreview = lazy(() => import('./deck-preview.tsx').then(module => ({ default: module.DeckPreview })));

const MEDIA = new Set(['image', 'audio', 'video']);

/** A picture, recording or video shown from its bytes, with a button that downloads it under its name. */
function MediaPreview({ asset, name }: { asset: WorkspaceAsset; name: string }) {
  const [failed, setFailed] = useState(false);
  const url = `data:${asset.mime};base64,${asset.data}`;
  const media = () => {
    if (failed)
      return (
        <p role="alert" className="text-muted-foreground text-sm">
          {t('The file could not be shown')}
        </p>
      );
    if (asset.kind === 'audio')
      // biome-ignore lint/a11y/useMediaCaption: a workspace recording has no caption track to attach
      return <audio className="w-full" src={url} controls onError={() => setFailed(true)} />;
    if (asset.kind === 'video')
      // biome-ignore lint/a11y/useMediaCaption: a workspace video has no caption track to attach
      return <video className="m-auto max-h-[70vh] max-w-full" src={url} controls onError={() => setFailed(true)} />;
    return (
      <img
        className="m-auto block max-h-[70vh] max-w-full rounded-xl object-contain"
        src={url}
        alt={name}
        decoding="async"
        onError={() => setFailed(true)}
      />
    );
  };
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {media()}
      <Button
        variant="outline"
        size="sm"
        className="self-end"
        aria-label={t('Download original {name}', { name })}
        onClick={() => downloadMarkdownAsset(asset)}
      >
        <Download aria-hidden />
        {t('Download')}
      </Button>
    </div>
  );
}

type Load = { asset?: WorkspaceAsset; error?: string; unavailable?: boolean };

/**
 * A button that opens a workspace file (a `*.deck.json` deck, an HTML page or any previewable file) in a dialog.
 * `children` is what the button shows: a link in a reply, a file card on a sent message, a Library tile.
 */
export function WorkspaceFileButton({
  path,
  className,
  label,
  children,
}: {
  path: string;
  className?: string;
  label?: string;
  children: ReactNode;
}) {
  // A reply rendered outside the app (a test) has no session: its files show as not connected.
  const preview = useContext(AppContext)?.session.domains.preview;
  // The same functions on every render: a viewer reads its file again when they change.
  const io = useMemo(
    () => ({
      requestAsset: (next: string) => preview!.getAsset(next),
      saveAsset: (next: string, data: string, version: string) => preview!.saveAsset(next, data, version),
      officePreview: (next: string, version?: string) => preview!.officePreview(next, version),
    }),
    [preview],
  );
  const [open, setOpen] = useState(false);
  const [load, setLoad] = useState<Load>({});
  const { asset, error, unavailable } = load;
  // Each opening reads the file again (a save made the last time, or by the agent since, is what shows, and its
  // version is what the next save names); an answer to an earlier opening is dropped.
  const reading = useRef(0);
  const show = () => {
    setOpen(true);
    const attempt = ++reading.current;
    const settle = (next: Load) => {
      if (attempt === reading.current) setLoad(next);
    };
    setLoad({});
    if (!preview) return settle({ unavailable: true });
    preview.getAsset(path).then(
      result => settle({ asset: result }),
      (reason: unknown) =>
        settle(
          isUnavailable(reason)
            ? { unavailable: true }
            : { error: reason instanceof Error ? reason.message : String(reason) },
        ),
    );
  };
  const name = path.split('/').pop() || path;
  const media = Boolean(asset && MEDIA.has(asset.kind));
  // The file preview brings its own header row; so does the dialog until the file arrives.
  const filePreview = !media && !isDeckFile(name) && asset?.kind !== 'html';
  const tall = filePreview && /\.(?:pdf|docx|xlsx|pptx)$/i.test(name);
  const heading = <DialogTitle className="min-w-0 flex-1 truncate pe-2 leading-normal">{label ?? name}</DialogTitle>;
  const body = () => {
    const waiting = (content: ReactNode) => (
      <>
        <PreviewHeader title={heading} />
        {content}
      </>
    );
    if (unavailable) return waiting(<NotConnected />);
    if (error)
      return waiting(
        <p role="alert" className="p-4">
          {error}
        </p>,
      );
    if (!asset)
      return waiting(
        <p role="status" className="p-4">
          {t('Opening…')}
        </p>,
      );
    if (media) return <MediaPreview asset={asset} name={label ?? name} />;
    if (isDeckFile(name))
      return <DeckPreview source={asset} requestAsset={io.requestAsset} saveAsset={io.saveAsset} title={name} />;
    if (asset.kind === 'html')
      return <ArtifactPreview source={asset} requestAsset={io.requestAsset} saveAsset={io.saveAsset} title={name} />;
    return <FilePreview source={asset} title={heading} requestOfficePreview={io.officePreview} />;
  };
  return (
    <>
      <button type="button" className={className} aria-label={label} onClick={show}>
        {children}
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        {/* A file preview brings its own one-row header (title, actions, close) and scrolls inside itself, edge to
          edge; a PDF (or Office layout) opens at full height. */}
        <DialogContent
          showCloseButton={!filePreview}
          className={cn(
            'max-h-[90vh] w-[min(60rem,94vw)] max-w-none overflow-auto sm:max-w-none',
            filePreview && 'flex flex-col gap-0 overflow-hidden p-0',
            tall && 'h-[90vh]',
          )}
        >
          {!filePreview && <DialogTitle>{label ?? name}</DialogTitle>}
          <DialogDescription className="sr-only">{path}</DialogDescription>
          <Suspense
            fallback={
              <p role="status" className="p-4">
                {t('Opening…')}
              </p>
            }
          >
            {body()}
          </Suspense>
        </DialogContent>
      </Dialog>
    </>
  );
}

/**
 * A link's target as a decoded, normalized path inside /work, resolved against `basePath` (the file the link was
 * written in) when known; undefined for web, mail and anchor links and for anything outside the workspace.
 */
export function workspacePath(href: string, basePath?: string): string | undefined {
  return workspaceReference(href, basePath);
}

/** A workspace file named in a reply: a link-styled button that opens it. */
export function WorkspaceLink({ path, children }: { path: string; children?: ReactNode }) {
  const Icon = isDeckFile(path) ? Presentation : FileText;
  return (
    <WorkspaceFileButton
      path={path}
      className="markdown-file-link inline-flex cursor-pointer items-baseline gap-1 text-primary underline underline-offset-3 [&_svg]:size-3.5 [&_svg]:self-center"
    >
      <Icon aria-hidden />
      {children}
    </WorkspaceFileButton>
  );
}
