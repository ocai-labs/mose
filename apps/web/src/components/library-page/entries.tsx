import type { UploadListing } from '@mose/protocol';
import {
  AudioLines,
  File,
  FileText,
  Film,
  Folder,
  ImageIcon,
  type LucideIcon,
  MoreHorizontal,
  Pencil,
  Trash2,
} from 'lucide-react';
import { type ReactNode, useState } from 'react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { WorkspaceFileButton } from '@/components/workspace-file.tsx';
import { usePage } from '@/hooks/use-page.ts';
import { formatSize } from '@/lib/chat/attachments.ts';
import { whenLabel } from '@/lib/chat/schedule.ts';
import { useServices, useSituation } from '@/lib/connection/context.ts';
import { isUnavailable } from '@/lib/connection/domain.ts';
import { t } from '@/lib/i18n.ts';
import { type EntrySort, type LibraryEntry, type UploadCategory, uploadCategory } from '@/lib/library.ts';
import { cn } from '@/lib/utils';
import { useZone } from './layout.tsx';

const categoryIcon: Record<UploadCategory, LucideIcon> = {
  documents: FileText,
  folders: Folder,
  other: File,
  images: ImageIcon,
  videos: Film,
  audio: AudioLines,
};
export const entryIcon = (entry: LibraryEntry): LucideIcon =>
  entry.upload ? categoryIcon[uploadCategory(entry.upload)] : FileText;

/**
 * What a click on an entry does: an agent document opens the document viewer, a folder its file list in the Library,
 * any other upload the workspace file preview.
 */
function EntryOpen({ entry, className, children }: { entry: LibraryEntry; className: string; children: ReactNode }) {
  const { openDoc, openFolder } = usePage();
  const upload = entry.upload;
  if (upload && upload.kind !== 'folder')
    return (
      <WorkspaceFileButton path={upload.path} label={upload.name} className={className}>
        {children}
      </WorkspaceFileButton>
    );
  return (
    <button
      type="button"
      className={className}
      onClick={() => (upload ? openFolder(upload.path) : entry.doc && openDoc(entry.doc.docId, entry.doc.title))}
    >
      {children}
    </button>
  );
}

/** A list row: icon, name, type, when, size, and (for an upload) Rename and Delete. */
export function EntryRow({ entry, compact }: { entry: LibraryEntry; compact: boolean }) {
  const zone = useZone();
  const Icon = entryIcon(entry);
  return (
    <div className="group flex items-center gap-1 rounded-xl hover:bg-foreground/4">
      <EntryOpen
        entry={entry}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-xl px-2 py-2 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <span className="grid size-9 shrink-0 place-items-center rounded-[10px] bg-primary/10 text-primary">
          <Icon className="size-4" />
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-body">{entry.name}</span>
          <span className="truncate text-footnote text-muted-foreground">
            {compact ? `${entry.type} · ${whenLabel(entry.at, zone)}` : entry.type}
          </span>
        </span>
        {!compact && (
          <>
            <span className="w-32 shrink-0 text-right text-footnote text-muted-foreground">
              {whenLabel(entry.at, zone)}
            </span>
            <span className="w-20 shrink-0 text-right text-footnote text-muted-foreground tabular-nums">
              {entry.size !== undefined ? formatSize(entry.size) : ''}
            </span>
          </>
        )}
      </EntryOpen>
      <span className="w-8 shrink-0">{entry.upload && <UploadActions upload={entry.upload} />}</span>
    </div>
  );
}

/** A Recent card: the icon, the name over two lines, the type and when. */
export function EntryCard({ entry }: { entry: LibraryEntry }) {
  const zone = useZone();
  const Icon = entryIcon(entry);
  return (
    <EntryOpen
      entry={entry}
      className="flex h-full w-full cursor-pointer flex-col gap-2 rounded-2xl border bg-card p-4 text-left hover:bg-accent/50"
    >
      <span className="flex items-start gap-2">
        <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <span className="wrap-anywhere line-clamp-2 min-w-0 flex-1 font-medium text-body">{entry.name}</span>
      </span>
      {entry.doc && (
        <span className="wrap-anywhere line-clamp-2 text-muted-foreground text-subheadline">
          {entry.doc.summary || t('(No summary)')}
        </span>
      )}
      <span className="mt-auto truncate text-caption-1 text-muted-foreground">
        {`${entry.type} · ${whenLabel(entry.at, zone)}`}
      </span>
    </EntryOpen>
  );
}

const sortLabels: Record<EntrySort, string> = {
  modified: t('Last modified'),
  name: t('Name'),
  type: t('Type'),
  size: t('Size'),
};
/** The order of a list: last modified (the default), name, type or size. */
export function SortSelect({ value, onChange }: { value: EntrySort; onChange(next: EntrySort): void }) {
  const items = (Object.keys(sortLabels) as EntrySort[]).map(key => ({ value: key, label: sortLabels[key] }));
  return (
    <Select items={items} value={value} onValueChange={next => next && onChange(next as EntrySort)}>
      <SelectTrigger size="sm" aria-label={t('Sort by')} className="min-w-0">
        <SelectValue />
      </SelectTrigger>
      <SelectContent className="w-auto min-w-(--anchor-width)">
        {items.map(item => (
          <SelectItem key={item.value} value={item.value}>
            {item.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** Runs a Library change; a refusal shows in the failure toast (the host's `unavailable` shows nothing). */
function useLibraryChange() {
  const { session } = useServices();
  const [busy, setBusy] = useState(false);
  const run = async (work: () => Promise<unknown>, close: () => void) => {
    setBusy(true);
    try {
      await work();
      close();
    } catch (error) {
      if (!isUnavailable(error)) session.fail(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };
  return { session, busy, run };
}

/** An upload's ⋯ menu: Rename (the name the Library shows) and Delete (from the workspace, after a confirm). */
export function UploadActions({ upload, className }: { upload: UploadListing; className?: string }) {
  const offline = useSituation().blocked.actions;
  const [renaming, setRenaming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          disabled={offline}
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              className={cn(
                'rounded-full text-muted-foreground opacity-0 focus-visible:opacity-100 group-hover:opacity-100 data-popup-open:opacity-100',
                className,
              )}
              title={t('More')}
              aria-label={t('More: {name}', { name: upload.name })}
            />
          }
        >
          <MoreHorizontal />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-auto">
          <DropdownMenuItem onClick={() => setRenaming(true)}>
            <Pencil />
            {t('Rename')}
          </DropdownMenuItem>
          <DropdownMenuItem variant="destructive" onClick={() => setDeleting(true)}>
            <Trash2 />
            {t('Delete')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {renaming && <RenameDialog upload={upload} onClose={() => setRenaming(false)} />}
      <DeleteDialog upload={upload} open={deleting} onOpenChange={setDeleting} />
    </>
  );
}

/** The name the Library shows for an upload; the file in the workspace keeps its own. */
function RenameDialog({ upload, onClose }: { upload: UploadListing; onClose(): void }) {
  const { session, busy, run } = useLibraryChange();
  const [name, setName] = useState(upload.name);
  return (
    <Dialog open onOpenChange={open => !open && onClose()}>
      <DialogContent>
        <form
          className="contents"
          onSubmit={event => {
            event.preventDefault();
            if (name.trim()) void run(() => session.domains.library.renameUpload(upload.path, name.trim()), onClose);
          }}
        >
          <DialogHeader>
            <DialogTitle>{t('Rename')}</DialogTitle>
            <DialogDescription>
              {t('The new name is shown in the Library. The file in the workspace keeps its own name.')}
            </DialogDescription>
          </DialogHeader>
          <Input
            value={name}
            onChange={event => setName(event.target.value)}
            aria-label={t('Name')}
            maxLength={120}
            autoFocus
          />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {t('Cancel')}
            </Button>
            <Button type="submit" disabled={busy || !name.trim() || name.trim() === upload.name}>
              {t('Save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Deletes an upload from the workspace, after saying it cannot be undone. */
function DeleteDialog({
  upload,
  open,
  onOpenChange,
}: {
  upload: UploadListing;
  open: boolean;
  onOpenChange(open: boolean): void;
}) {
  const { session, busy, run } = useLibraryChange();
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t('Delete “{name}”?', { name: upload.name })}</AlertDialogTitle>
          <AlertDialogDescription>
            {upload.kind === 'folder'
              ? t(
                  'The folder and its files are removed from the agent’s workspace. This cannot be undone. What the agent already read stays in its conversation.',
                )
              : t(
                  'The file is removed from the agent’s workspace. This cannot be undone. What the agent already read stays in its conversation.',
                )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t('Cancel')}</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={busy}
            onClick={() =>
              void run(
                () => session.domains.library.deleteUpload(upload.path),
                () => onOpenChange(false),
              )
            }
          >
            {t('Delete')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
