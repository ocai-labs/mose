import type { WorkspaceAsset } from '@mose/protocol';
import {
  ChevronLeft,
  ChevronRight,
  Download,
  FileDown,
  Maximize,
  Pencil,
  Presentation,
  Printer,
  Save,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { t } from '@/lib/i18n.ts';
import { workspaceReference } from '@/lib/markdown/resource.ts';
import { decodeArtifact, type RequestArtifactAsset, type SaveArtifactAsset } from '@/lib/preview/artifact-content.ts';
import { type Deck, type DeckTextField, editDeckText, PAGE, parseDeck, serializeDeck } from '@/lib/preview/deck.ts';
import { type DeckPicture, writeDeckPptx } from '@/lib/preview/deck-export.ts';
import { cn } from '@/lib/utils';
import { downloadBlob, failureText, fullScreen, isConflict, SaveConflict, StatusLines } from './artifact-preview.tsx';
import { DeckPageCanvas, ScaledDeckPage } from './deck-page.tsx';
import { Button } from './ui/button';
import { Card } from './ui/card';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './ui/dialog';

const IMAGE = /^image\/(?:png|jpeg|gif|webp)(?:;|$)/i;

type Pictures = ReadonlyMap<number, DeckPicture | 'missing'>;

/**
 * Where a page's picture is read from: an https URL, or a workspace file resolved next to the deck (inside /work);
 * undefined for anything else.
 */
export function deckPictureSource(reference: string, deckPath: string): string | undefined {
  const value = reference.trim();
  if (/^https:\/\//i.test(value)) return value;
  return workspaceReference(value, deckPath);
}

async function loadPicture(target: string, requestAsset: RequestArtifactAsset): Promise<DeckPicture> {
  const asset = await requestAsset(target);
  if (!IMAGE.test(asset.mime)) throw new Error('not an image');
  const url = `data:${asset.mime.split(';')[0]};base64,${asset.data}`;
  const image = new Image();
  image.src = url;
  await image.decode();
  return { url, width: image.naturalWidth, height: image.naturalHeight };
}

/**
 * Each content page's picture, loaded one after another; 'missing' for one that could not be. Web pictures are left
 * out (not loaded, not missing) unless `remote`: the card's cover does not fetch them until the user opens the deck.
 */
async function loadPictures(
  deck: Deck,
  path: string,
  requestAsset: RequestArtifactAsset,
  remote: boolean,
  progress: (pictures: Pictures) => void,
) {
  const loaded = new Map<number, DeckPicture | 'missing'>();
  for (const [index, page] of deck.pages.entries()) {
    if (!page.picture || page.layout !== 'content') continue;
    const target = deckPictureSource(page.picture, path);
    if (target && !remote && /^https:/i.test(target)) continue;
    loaded.set(
      index,
      target ? await loadPicture(target, requestAsset).catch(() => 'missing' as const) : ('missing' as const),
    );
    progress(new Map(loaded));
  }
}

/** The page fields whose text differs between `edited` and `original`, one per paragraph. */
function changedDeckTexts(original: Deck | undefined, edited: Deck): string {
  const texts: string[] = [];
  for (const [index, page] of edited.pages.entries()) {
    const before = original?.pages[index];
    for (const key of ['heading', 'subheading', 'caption', 'speakerNotes'] as const)
      if (page[key] && page[key] !== before?.[key]) texts.push(page[key]);
    for (const [at, point] of (page.points ?? []).entries()) if (point !== before?.points?.[at]) texts.push(point);
  }
  return texts.join('\n\n');
}

/**
 * Printing shows only the deck: while it is mounted, <body> hides every other child in print, and each page is one
 * sheet of the named @page `deck` (index.css), sized to the page canvas.
 */
const printOnly = ['print:[&>:not([data-deck-print])]:hidden!'];
function DeckPrint({ deck, pictures }: { deck: Deck; pictures: Pictures }) {
  return createPortal(
    <div data-deck-print className="hidden print:block">
      {deck.pages.map((_, index) => (
        <div
          // biome-ignore lint/suspicious/noArrayIndexKey: pages are positional; the page index is the identity (pictures are keyed by it)
          key={index}
          className="break-after-page overflow-hidden [page:deck]"
          style={{ width: PAGE.width, height: PAGE.height }}
        >
          <DeckPageCanvas deck={deck} index={index} picture={pictures.get(index)} />
        </div>
      ))}
    </div>,
    document.body,
  );
}

/**
 * The deck file: its pages as edited here, their pictures (web ones once `remote`), and saving the edits back. A save
 * refused because the file changed keeps the user's text (`conflict`) until they reload the latest version.
 */
function useDeck(
  source: WorkspaceAsset,
  requestAsset: RequestArtifactAsset,
  saveAsset: SaveArtifactAsset | undefined,
  remote: boolean,
) {
  const [asset, setAsset] = useState(source);
  // The deck as read from the file, and as edited here.
  const [parsed, setParsed] = useState<Deck>();
  const [deck, setDeck] = useState<Deck>();
  const [pictures, setPictures] = useState<Pictures>(new Map());
  const [dirty, setDirty] = useState(false),
    [busy, setBusy] = useState(false);
  const [error, setError] = useState(''),
    [status, setStatus] = useState(''),
    [conflict, setConflict] = useState<string>();
  useEffect(() => {
    setAsset(source);
    setDirty(false);
    setConflict(undefined);
  }, [source]);
  useEffect(() => {
    setError('');
    setParsed(undefined);
    setDeck(undefined);
    try {
      const read = parseDeck(decodeArtifact(asset));
      setParsed(read);
      setDeck(read);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('The presentation cannot be read'));
    }
  }, [asset]);
  useEffect(() => {
    let live = true;
    setPictures(new Map());
    if (parsed)
      void loadPictures(parsed, asset.path, requestAsset, remote, loaded => {
        if (live) setPictures(loaded);
      });
    return () => {
      live = false;
    };
  }, [parsed, asset.path, requestAsset, remote]);
  const edit = (index: number, target: DeckTextField, value: string) => {
    if (!deck) return;
    setDeck(editDeckText(deck, index, target, value));
    setDirty(true);
  };
  const save = async () => {
    if (!deck || !saveAsset || !asset.version) return;
    setBusy(true);
    setError('');
    setStatus('');
    try {
      setAsset(await saveAsset(asset.path, serializeDeck(decodeArtifact(asset), deck), asset.version));
      setDirty(false);
      setStatus(t('Changes saved'));
    } catch (cause) {
      if (isConflict(cause)) setConflict(changedDeckTexts(parsed, deck));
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
      setAsset(await requestAsset(asset.path));
      setDirty(false);
      setConflict(undefined);
    } catch (cause) {
      setError(failureText(cause, t('The file could not be read')));
    } finally {
      setBusy(false);
    }
  };
  return {
    asset,
    deck,
    pictures,
    dirty,
    busy,
    setBusy,
    error,
    setError,
    status,
    setStatus,
    conflict,
    edit,
    save,
    reload,
  };
}

type DeckState = ReturnType<typeof useDeck>;

/** Exports the deck as an editable PPTX (pictures that did not load are left out) and prints it as a PDF. */
function useDeckExport(state: DeckState, filename: string, missing: number[]) {
  const [printing, setPrinting] = useState(false);
  const { deck, pictures, setBusy, setError, setStatus } = state;
  const exportPptx = async () => {
    if (!deck) return;
    setBusy(true);
    setError('');
    setStatus(t('Creating PPTX…'));
    try {
      const loaded = new Map(
        [...pictures].flatMap(([index, value]) => (value === 'missing' ? [] : [[index, value] as const])),
      );
      downloadBlob(await writeDeckPptx(deck, loaded), `${filename}.pptx`);
      setStatus(
        missing.length
          ? t('PPTX exported; pictures on page {pages} could not be loaded and were left blank', {
              pages: missing.join(', '),
            })
          : t('PPTX exported'),
      );
    } catch (cause) {
      setStatus('');
      setError(cause instanceof Error ? cause.message : t('Export failed; try again'));
    } finally {
      setBusy(false);
    }
  };
  const printPdf = () => {
    document.body.classList.add(...printOnly);
    flushSync(() => setPrinting(true));
    const done = () => {
      document.body.classList.remove(...printOnly);
      setPrinting(false);
      removeEventListener('afterprint', done);
    };
    addEventListener('afterprint', done);
    requestAnimationFrame(() => {
      try {
        print();
      } catch {
        done();
        setError(t('This browser cannot open the print window'));
      }
    });
  };
  return { printing, exportPptx, printPdf };
}

/** The chat's card for a deck: its cover page and name; opens the viewer. */
function DeckCard({ state, name, onOpen }: { state: DeckState; name: string; onOpen(): void }) {
  const { deck, pictures, error, dirty } = state;
  return (
    <Card size="sm" className="w-full max-w-md gap-0 py-0">
      <button
        type="button"
        className="grid cursor-pointer text-left"
        aria-label={t('Open {name}', { name })}
        onClick={onOpen}
      >
        {deck ? (
          <ScaledDeckPage deck={deck} index={0} picture={pictures.get(0)} className="border-b" />
        ) : (
          <span className="grid aspect-video place-items-center border-b bg-muted text-muted-foreground text-sm">
            {error || t('Reading the presentation…')}
          </span>
        )}
        <span className="flex items-center gap-3 px-3 py-2.5">
          <Presentation className="size-5 shrink-0 text-muted-foreground" />
          <span className="min-w-0">
            <span className="block truncate font-medium">{name}</span>
            <span className="block text-muted-foreground text-xs">
              {deck ? t('{count}-page presentation', { count: deck.pages.length }) : t('Presentation')}
              {dirty ? ` · ${t('Unsaved changes')}` : ''}
            </span>
          </span>
        </span>
      </button>
    </Card>
  );
}

/** The strip of page thumbnails under the stage; the current page is outlined. */
function Thumbnails({
  deck,
  pictures,
  current,
  onSelect,
}: {
  deck: Deck;
  pictures: Pictures;
  current: number;
  onSelect(index: number): void;
}) {
  return (
    // biome-ignore lint/a11y/useAriaPropsSupportedByRole: TODO(a11y): the thumbnail strip label is not announced without a role; adding one changes the accessibility tree
    <div className="flex gap-2 overflow-x-auto p-0.5" aria-label={t('Page thumbnails')}>
      {deck.pages.map((page, index) => (
        <button
          // biome-ignore lint/suspicious/noArrayIndexKey: pages are positional; the page index is the identity (pictures and current are keyed by it)
          key={index}
          type="button"
          aria-label={t('Page {number}: {heading}', { number: index + 1, heading: page.heading })}
          aria-current={index === current}
          className={cn(
            'w-28 shrink-0 cursor-pointer overflow-hidden rounded-md text-left ring-1 ring-border',
            index === current && 'ring-2 ring-primary',
          )}
          onClick={() => onSelect(index)}
        >
          <ScaledDeckPage deck={deck} index={index} picture={pictures.get(index)} />
          <span className="block truncate px-1.5 py-1 text-[0.6875rem]">
            {index + 1}. {page.heading}
          </span>
        </button>
      ))}
    </div>
  );
}

/** The line under the viewer: the original file, what editing or exporting does, and pictures that did not load. */
function DeckFooter({ state, editing, missing }: { state: DeckState; editing: boolean; missing: number[] }) {
  const { asset } = state;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground text-xs">
      <Button
        variant="link"
        size="sm"
        className="h-auto px-0"
        onClick={() => downloadBlob(new Blob([decodeArtifact(asset)], { type: 'application/json' }), asset.name)}
      >
        <Download />
        {t('Original file')}
      </Button>
      <span>
        {editing
          ? t('Click text on the page to edit it; saving writes it back to the file.')
          : t(
              'Text in the PPTX stays editable; fonts and line breaks may differ slightly from the preview. The PDF comes from the browser print dialog: choose “Save as PDF” there.',
            )}
      </span>
      {missing.length > 0 && (
        <span className="text-warning">
          {t('Pictures on page {pages} could not be loaded and are left blank in the preview and export.', {
            pages: missing.join(', '),
          })}
        </span>
      )}
    </div>
  );
}

interface DeckViewerProps {
  source: WorkspaceAsset;
  state: DeckState;
  name: string;
  filename: string;
  missing: number[];
  canSave: boolean;
  open: boolean;
  onOpenChange(open: boolean): void;
}

/** The page viewer: turn pages, edit text in place, save, export PPTX, print. */
function DeckViewer({ source, state, name, filename, missing, canSave, open, onOpenChange }: DeckViewerProps) {
  const { asset, deck, pictures, dirty, busy, setError } = state;
  const [current, setCurrent] = useState(0),
    [editing, setEditing] = useState(false);
  const stage = useRef<HTMLDivElement>(null);
  const { printing, exportPptx, printPdf } = useDeckExport(state, filename, missing);
  const count = deck?.pages.length ?? 0;
  // biome-ignore lint/correctness/useExhaustiveDependencies: another file opens at its first page
  useEffect(() => setCurrent(0), [source]);
  const go = useCallback(
    (step: number) => setCurrent(index => Math.max(0, Math.min(count - 1, index + step))),
    [count],
  );
  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent
          className="flex max-h-[calc(100dvh-1.5rem)] w-[min(72rem,calc(100vw-1.5rem))] max-w-none flex-col gap-3 overflow-hidden sm:max-w-none"
          onKeyDown={event => {
            if ((event.target as HTMLElement).isContentEditable) return;
            if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
              event.preventDefault();
              go(event.key === 'ArrowRight' ? 1 : -1);
            }
          }}
        >
          <div className="pr-8">
            <DialogTitle className="truncate">{name}</DialogTitle>
            <DialogDescription>
              {t('{count} pages · arrow keys turn pages', { count })}
              {dirty ? ` · ${t('Changes not saved yet')}` : ''}
            </DialogDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="icon-sm"
              aria-label={t('Previous page')}
              disabled={current === 0}
              onClick={() => go(-1)}
            >
              <ChevronLeft />
            </Button>
            <span className="min-w-14 text-center text-sm tabular-nums" aria-live="polite">
              {count ? current + 1 : 0} / {count}
            </span>
            <Button
              variant="outline"
              size="icon-sm"
              aria-label={t('Next page')}
              disabled={current >= count - 1}
              onClick={() => go(1)}
            >
              <ChevronRight />
            </Button>
            <Button variant="ghost" size="sm" onClick={() => fullScreen(stage, setError)}>
              <Maximize />
              {t('Full screen')}
            </Button>
            <span className="flex-1" />
            {canSave && (
              <Button
                variant="outline"
                size="sm"
                disabled={!deck || busy || !asset.version}
                aria-pressed={editing}
                onClick={() => setEditing(value => !value)}
              >
                <Pencil />
                {editing ? t('Done editing') : t('Edit text')}
              </Button>
            )}
            {canSave && (
              <Button
                variant="outline"
                size="sm"
                disabled={busy || !dirty || !asset.version}
                onClick={() => {
                  void state.save();
                }}
              >
                <Save />
                {t('Save')}
              </Button>
            )}
            <Button
              variant="outline"
              size="sm"
              disabled={!deck || busy}
              onClick={() => {
                void exportPptx();
              }}
            >
              <FileDown />
              PPTX
            </Button>
            <Button variant="outline" size="sm" disabled={!deck || busy} onClick={printPdf}>
              <Printer />
              {t('Print / PDF')}
            </Button>
          </div>
          <div
            ref={stage}
            className="grid min-h-0 flex-1 place-items-center overflow-auto rounded-lg bg-muted p-3 [&:fullscreen]:bg-black [&:fullscreen]:p-0"
          >
            {deck ? (
              <ScaledDeckPage
                deck={deck}
                index={current}
                picture={pictures.get(current)}
                editing={editing}
                onEdit={(target, value) => state.edit(current, target, value)}
                className="max-w-[calc((100dvh-17rem)*16/9)] rounded-md shadow-sm [:fullscreen_&]:max-w-[calc(100dvh*16/9)] [:fullscreen_&]:rounded-none"
              />
            ) : (
              <p role="status" className="text-muted-foreground text-sm">
                {state.error || t('Reading the presentation…')}
              </p>
            )}
          </div>
          {deck && count > 1 && <Thumbnails deck={deck} pictures={pictures} current={current} onSelect={setCurrent} />}
          {deck?.pages[current]?.speakerNotes && (
            <details className="text-sm">
              <summary className="cursor-pointer text-muted-foreground">{t('Speaker notes')}</summary>
              <p className="mt-1 whitespace-pre-wrap">{deck.pages[current]!.speakerNotes}</p>
            </details>
          )}
          <StatusLines error={state.error} status={state.status} />
          <SaveConflict
            text={state.conflict}
            busy={busy}
            onReload={() => void state.reload().then(() => setEditing(false))}
          />
          <DeckFooter state={state} editing={editing} missing={missing} />
        </DialogContent>
      </Dialog>
      {printing && deck && <DeckPrint deck={deck} pictures={pictures} />}
    </>
  );
}

/** A `*.deck.json` presentation: a cover card in the chat, a page viewer with in-place text editing, and exports. */
export function DeckPreview({
  source,
  requestAsset,
  saveAsset,
  title,
}: {
  source: WorkspaceAsset;
  requestAsset: RequestArtifactAsset;
  saveAsset?: SaveArtifactAsset | undefined;
  title?: string | undefined;
}) {
  const [open, setOpen] = useState(false);
  // Web pictures are fetched only once the user opens the deck, not for the card's cover.
  const [opened, setOpened] = useState(false);
  const state = useDeck(source, requestAsset, saveAsset, opened);
  const { deck, pictures, asset } = state;
  const name = title?.replace(/\.deck\.json$/i, '') || deck?.name || asset.name;
  const filename = (deck?.name || name).replace(/[\\/:*?"<>|]/g, '_').slice(0, 100) || 'deck';
  const missing = useMemo(
    () => [...pictures].filter(([, value]) => value === 'missing').map(([index]) => index + 1),
    [pictures],
  );
  return (
    <>
      <DeckCard
        state={state}
        name={name}
        onOpen={() => {
          setOpened(true);
          setOpen(true);
        }}
      />
      <DeckViewer
        source={source}
        state={state}
        name={name}
        filename={filename}
        missing={missing}
        canSave={Boolean(saveAsset)}
        open={open}
        onOpenChange={setOpen}
      />
    </>
  );
}
