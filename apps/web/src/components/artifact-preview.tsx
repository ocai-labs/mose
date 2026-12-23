import type { WorkspaceAsset } from '@mose/protocol';
import { FileCode, Maximize, Pencil, Play, Save } from 'lucide-react';
import { type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import { copyText } from '@/lib/clipboard.ts';
import { isUnavailable } from '@/lib/connection/domain.ts';
import { HostError } from '@/lib/connection/transport.ts';
import { t } from '@/lib/i18n.ts';
import {
  decodeArtifact,
  editArtifactText,
  type ParsedArtifact,
  parseArtifact,
  prepareArtifactPage,
  type RequestArtifactAsset,
  type SaveArtifactAsset,
} from '@/lib/preview/artifact-content.ts';
import { ArtifactFrame, InteractiveArtifactFrame } from './artifact-frame.tsx';
import { Button } from './ui/button';
import { Card } from './ui/card';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './ui/dialog';

interface Props {
  source: WorkspaceAsset;
  requestAsset: RequestArtifactAsset;
  saveAsset?: SaveArtifactAsset | undefined;
  title?: string | undefined;
}

export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob),
    link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Asks for one resource at a time, and once per path while it is in flight. */
function useQueuedRequest(requestAsset: RequestArtifactAsset): RequestArtifactAsset {
  const requestRef = useRef(requestAsset);
  requestRef.current = requestAsset;
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const inFlight = useRef(new Map<string, Promise<WorkspaceAsset>>());
  return useCallback((path: string) => {
    const existing = inFlight.current.get(path);
    if (existing) return existing;
    const pending = queue.current.then(() => requestRef.current(path));
    queue.current = pending.catch(() => {});
    inFlight.current.set(path, pending);
    void pending
      .finally(() => {
        if (inFlight.current.get(path) === pending) inFlight.current.delete(path);
      })
      .catch(() => {});
    return pending;
  }, []);
}

/** The page prepared for a frame (resources inlined, web ones only when `remote`) while `ready`; '' until then. */
function usePrepared(
  artifact: ParsedArtifact | undefined,
  path: string,
  request: RequestArtifactAsset,
  { interactive, remote, ready }: { interactive: boolean; remote: boolean; ready: boolean },
  onError: (message: string) => void,
) {
  const [html, setHtml] = useState('');
  const failed = useRef(onError);
  failed.current = onError;
  useEffect(() => {
    let active = true;
    setHtml('');
    if (ready && artifact)
      void prepareArtifactPage(artifact.page, path, request, { interactive, remote })
        .then(prepared => {
          if (active) setHtml(prepared);
        })
        .catch(cause => {
          if (active) failed.current(String(cause));
        });
    return () => {
      active = false;
    };
  }, [artifact, path, request, interactive, remote, ready]);
  return html;
}

/** The static page (web resources fetched once the user has `opened` it) and, while `interactive`, the interactive one. */
function useFrames(
  artifact: ParsedArtifact | undefined,
  path: string,
  request: RequestArtifactAsset,
  { opened, interactive }: { opened: boolean; interactive: boolean },
  onError: (message: string) => void,
) {
  const html = usePrepared(artifact, path, request, { interactive: false, remote: opened, ready: true }, onError);
  const interactiveHtml = usePrepared(
    artifact,
    path,
    request,
    { interactive: true, remote: true, ready: interactive },
    onError,
  );
  return { html, interactiveHtml };
}

/** The chat's card for an HTML page: its thumbnail and name; opens the viewer. */
function ArtifactCard({
  html,
  title,
  error,
  pending,
  onOpen,
}: {
  html: string;
  title: string;
  error: string;
  pending: boolean;
  onOpen(): void;
}) {
  return (
    <Card size="sm" className="w-full max-w-md gap-0 py-0">
      <button
        type="button"
        className="grid cursor-pointer text-left"
        aria-label={t('Open {name}', { name: title })}
        onClick={onOpen}
      >
        {html ? (
          <ArtifactFrame html={html} title={t('{name} thumbnail', { name: title })} thumbnail />
        ) : (
          <span className="grid aspect-video place-items-center bg-muted text-muted-foreground text-subheadline">
            {error || t('Loading the preview…')}
          </span>
        )}
        <span className="flex items-center gap-3 border-t px-3 py-2.5">
          <FileCode className="size-5 shrink-0 text-muted-foreground" />
          <span className="min-w-0">
            <span className="block truncate font-medium">{title}</span>
            <span className="block text-caption-1 text-muted-foreground">
              {t('HTML page')}
              {pending ? ` · ${t('Unsaved changes')}` : ''}
            </span>
          </span>
        </span>
      </button>
    </Card>
  );
}

/** Asks the browser to show the stage full screen; says so when it cannot. */
export function fullScreen(stage: RefObject<HTMLElement | null>, fail: (message: string) => void) {
  void stage.current?.requestFullscreen().catch(() => fail(t('This browser cannot enter full screen')));
}

interface ArtifactState {
  asset: WorkspaceAsset;
  artifact: ParsedArtifact | undefined;
  edits: Record<number, string>;
  dirty: boolean;
}

/** What a failed save or read says: "Not connected yet" for a host that has not built it, else its reason. */
export function failureText(cause: unknown, fallback: string): string {
  if (isUnavailable(cause)) return t('Not connected yet');
  return cause instanceof Error && cause.message ? cause.message : fallback;
}

/** A save refused because the file changed since it was read (asset.save answers 'conflict'). */
export const isConflict = (cause: unknown) => cause instanceof HostError && cause.code === 'conflict';

/** The page's texts the user wrote: those of `changed` the file as read does not have. */
function changedTexts(asset: WorkspaceAsset, changed: ParsedArtifact): string {
  let original: Set<string>;
  try {
    original = new Set(parseArtifact(decodeArtifact(asset), asset.name).page.texts);
  } catch {
    original = new Set();
  }
  return changed.page.texts.filter(text => !original.has(text)).join('\n\n');
}

/**
 * A workspace HTML file: its parsed source, the text edits made in the frame and not yet folded in, and saving them.
 * Folding edits in re-parses the file, which prepares the frame's page again. A save refused because the file changed
 * keeps the user's text (`conflict`) until they reload the latest version.
 */
function useArtifact(
  source: WorkspaceAsset,
  requestAsset: RequestArtifactAsset,
  saveAsset: SaveArtifactAsset | undefined,
) {
  const [state, setState] = useState<ArtifactState>({ asset: source, artifact: undefined, edits: {}, dirty: false });
  const [error, setError] = useState(''),
    [status, setStatus] = useState(''),
    [busy, setBusy] = useState(false),
    [conflict, setConflict] = useState<string>();
  useEffect(() => {
    setState(previous => ({ ...previous, asset: source, edits: {}, dirty: false }));
    setConflict(undefined);
  }, [source]);
  const { asset } = state;
  useEffect(() => {
    setError('');
    try {
      const artifact = parseArtifact(decodeArtifact(asset), asset.name);
      setState(previous => ({ ...previous, artifact }));
    } catch (cause) {
      setState(previous => ({ ...previous, artifact: undefined }));
      setError(cause instanceof Error ? cause.message : t('This file format cannot be previewed'));
    }
  }, [asset]);
  const editText = useCallback(
    (index: number, text: string) =>
      setState(previous => ({ ...previous, edits: { ...previous.edits, [index]: text } })),
    [],
  );
  /** Fold pending in-frame edits into the source; returns the updated artifact. */
  const applyEdits = () => {
    if (!state.artifact || !Object.keys(state.edits).length) return state.artifact;
    const artifact = parseArtifact(editArtifactText(state.artifact, state.edits), asset.name);
    setState(previous => ({ ...previous, artifact, edits: {}, dirty: true }));
    return artifact;
  };
  const save = async () => {
    const changed = applyEdits();
    if (!changed || !saveAsset || !asset.version) return;
    setBusy(true);
    setError('');
    setStatus('');
    try {
      const saved = await saveAsset(asset.path, changed.source, asset.version);
      setState(previous => ({ ...previous, asset: saved, dirty: false }));
      setStatus(t('Changes saved'));
    } catch (cause) {
      if (isConflict(cause)) setConflict(changedTexts(asset, changed));
      else setError(failureText(cause, t('Save failed; your changes are still here')));
    } finally {
      setBusy(false);
    }
  };
  /** Drops the edits and shows the file as it is now. */
  const reload = async () => {
    setBusy(true);
    setError('');
    setStatus('');
    try {
      const latest = await requestAsset(asset.path);
      setState({ asset: latest, artifact: undefined, edits: {}, dirty: false });
      setConflict(undefined);
    } catch (cause) {
      setError(failureText(cause, t('The file could not be read')));
    } finally {
      setBusy(false);
    }
  };
  const pending = state.dirty || Object.keys(state.edits).length > 0;
  return { ...state, pending, error, setError, status, busy, conflict, editText, applyEdits, save, reload };
}

/**
 * A save the host refused because the file changed since it was opened: the user's text to copy, and a way to the
 * file as it is now (which drops the unsaved edits).
 */
export function SaveConflict({ text, busy, onReload }: { text?: string | undefined; busy: boolean; onReload(): void }) {
  const [copied, setCopied] = useState(false);
  if (text === undefined) return null;
  return (
    <div role="alert" className="flex flex-col gap-2 rounded-lg border border-destructive/40 p-3 text-subheadline">
      <p>
        {t(
          'This file changed since you opened it, so your changes were not saved. Copy your text, then reload the latest version.',
        )}
      </p>
      {text && (
        <textarea
          readOnly
          value={text}
          aria-label={t('Your changes')}
          className="max-h-40 min-h-16 rounded-md border bg-transparent p-2 text-caption-1"
        />
      )}
      <div className="flex flex-wrap gap-2">
        {text && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              void copyText(text).then(
                () => setCopied(true),
                () => {},
              );
            }}
          >
            {copied ? t('Copied') : t('Copy your text')}
          </Button>
        )}
        <Button size="sm" disabled={busy} onClick={onReload}>
          {t('Reload the latest version')}
        </Button>
      </div>
    </div>
  );
}

/** A workspace HTML file. Static preview and text editing use a script-free
 * frame; optional interactions run in a separate opaque, network-disabled frame. */
export function ArtifactPreview({ source, requestAsset, saveAsset, title }: Props) {
  const request = useQueuedRequest(requestAsset);
  const page = useArtifact(source, request, saveAsset);
  const { asset, artifact, error, setError, busy, pending } = page;
  // Undefined until the user first opens the page: web stylesheets, pictures and fonts are fetched only from then on,
  // never for the card's thumbnail alone.
  const [open, setOpen] = useState<boolean>();
  const [editing, setEditing] = useState(false);
  const [interactive, setInteractive] = useState(false);
  const stage = useRef<HTMLDivElement>(null);
  const { html, interactiveHtml } = useFrames(
    artifact,
    asset.path,
    request,
    { opened: open !== undefined, interactive },
    setError,
  );
  const displayTitle = title || artifact?.title || asset.name;
  const finishEditing = () => {
    page.applyEdits();
    setEditing(false);
  };
  const stageContent = () => {
    if (interactive)
      return interactiveHtml ? (
        <InteractiveArtifactFrame
          key={asset.version}
          html={interactiveHtml}
          title={t('{name} interactive preview', { name: displayTitle })}
        />
      ) : (
        <p role="status" className="text-muted-foreground text-subheadline">
          {t('Preparing interactive resources…')}
        </p>
      );
    return html ? (
      <ArtifactFrame html={html} title={displayTitle} scrollable editing={editing} onEdit={page.editText} />
    ) : (
      <p role="status" className="text-muted-foreground text-subheadline">
        {error || t('Loading the preview…')}
      </p>
    );
  };
  const modeHint = () => {
    if (interactive) return t('Interaction runs in an isolated preview; external resources were loaded in advance.');
    if (editing) return t('Click text on the page to edit it; saving writes it back to the file.');
    return t('The static preview runs no scripts; switch to interactive mode when needed.');
  };

  return (
    <>
      <ArtifactCard html={html} title={displayTitle} error={error} pending={pending} onOpen={() => setOpen(true)} />
      <Dialog
        open={open ?? false}
        onOpenChange={next => {
          if (!next) finishEditing();
          setOpen(next);
        }}
      >
        <DialogContent className="flex max-h-[calc(100dvh-1.5rem)] w-[min(70rem,calc(100vw-1.5rem))] max-w-none flex-col gap-3 sm:max-w-none">
          <div className="pr-8">
            <DialogTitle className="truncate">{displayTitle}</DialogTitle>
            <DialogDescription>
              {t('HTML file')}
              {pending ? ` · ${t('Changes not saved yet')}` : ''}
            </DialogDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="ghost" size="sm" onClick={() => fullScreen(stage, setError)}>
              <Maximize />
              {t('Full screen')}
            </Button>
            <span className="flex-1" />
            <Button
              variant="outline"
              size="sm"
              disabled={!artifact || busy}
              aria-pressed={interactive}
              onClick={() => {
                finishEditing();
                setInteractive(value => !value);
              }}
            >
              <Play />
              {interactive ? t('Static preview') : t('Interactive mode')}
            </Button>
            {saveAsset && (
              <Button
                variant="outline"
                size="sm"
                disabled={!artifact || busy || !asset.version || interactive}
                aria-pressed={editing}
                onClick={() => (editing ? finishEditing() : setEditing(true))}
              >
                <Pencil />
                {editing ? t('Done editing') : t('Edit text')}
              </Button>
            )}
            {saveAsset && (
              <Button
                variant="outline"
                size="sm"
                disabled={busy || !asset.version || !pending}
                onClick={() => {
                  setEditing(false);
                  void page.save();
                }}
              >
                <Save />
                {t('Save')}
              </Button>
            )}
          </div>
          <div ref={stage} className="min-h-0 flex-1 overflow-auto rounded-lg [&:fullscreen]:bg-white">
            {stageContent()}
          </div>
          <StatusLines error={error} status={page.status} />
          <SaveConflict
            text={page.conflict}
            busy={busy}
            onReload={() => void page.reload().then(() => setEditing(false))}
          />
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-caption-1 text-muted-foreground">
            <Button
              variant="link"
              size="sm"
              className="h-auto px-0"
              onClick={() => {
                if (artifact) downloadBlob(new Blob([artifact.source], { type: asset.mime }), asset.name);
              }}
            >
              {t('Download original file')}
            </Button>
            <span>{modeHint()}</span>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** A viewer's error and status lines. */
export function StatusLines({ error, status }: { error: string; status: string }) {
  return (
    <>
      {error && (
        <p className="text-destructive text-subheadline" role="alert">
          {error}
        </p>
      )}
      {status && (
        <p className="text-muted-foreground text-subheadline" role="status">
          {status}
        </p>
      )}
    </>
  );
}
