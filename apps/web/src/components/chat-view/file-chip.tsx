// Files in the chat: a document or folder waiting in the composer (its pictures are image-tile.tsx's), and a file on a
// sent message.
import { CodeXml, FileText, FileX, Folder, X } from 'lucide-react';
import { useContext } from 'react';
import { WorkspaceFileButton } from '@/components/workspace-file.tsx';
import { PageContext } from '@/hooks/use-page.ts';
import { useUploads } from '@/hooks/use-uploads.ts';
import { attachmentLabel, type FileKind } from '@/lib/chat/attachments.ts';
import { t } from '@/lib/i18n.ts';
import { cn } from '@/lib/utils';

const TILE = 'relative h-22 w-29.25 shrink-0 overflow-hidden rounded-[18px]';

/**
 * A document or folder waiting in the composer, as a tile: a dim file (or folder) icon over the name in small grey
 * type (kind and size on hover), and the × at its top right. A long file name is cut before its extension, so the type
 * stays readable.
 */
export function FileTile({
  name,
  title,
  folder = false,
  onRemove,
}: {
  name: string;
  title: string;
  folder?: boolean;
  onRemove(): void;
}) {
  const dot = folder ? -1 : name.lastIndexOf('.');
  const [base, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  const Icon = folder ? Folder : FileText;
  return (
    <div className={cn(TILE, 'flex flex-col items-center justify-center gap-1.5 bg-foreground/12 px-3')} title={title}>
      <Icon className="size-6 text-foreground/38" />
      <span className="flex w-full justify-center text-caption-2 text-foreground/53">
        <span className="truncate">{base}</span>
        <span className="shrink-0">{ext}</span>
      </span>
      <button
        type="button"
        aria-label={t('Remove {name}', { name })}
        title={t('Remove attachment')}
        onClick={onRemove}
        className="absolute top-1.5 right-1.5 grid size-5 place-items-center rounded-full bg-[rgb(56_56_56/0.8)] text-white hover:bg-[rgb(56_56_56)]"
      >
        <X className="size-2.75" />
      </button>
    </div>
  );
}

/** The kinds shown with a code icon (plain text and data); the others keep a document icon. */
const CODE_KINDS = new Set<FileKind>(['txt', 'md', 'csv', 'tsv', 'json', 'text']);
const CARD =
  'flex h-15 w-70 max-w-full items-center gap-2 rounded-[22px] bg-card py-2.5 ps-3 pe-4 text-left dark:bg-[rgb(31_31_32)]';

/**
 * A file on a sent message: a 280 × 60 card with a blue-tinted icon square, the name, and the kind under it. A click
 * opens the file from the workspace, a folder its files in the Library. Deleted from the Library, the card says so and
 * opens nothing.
 */
export function SentFileCard({
  name,
  kind,
  path,
  files,
}: {
  name: string;
  kind: FileKind;
  path: string;
  files?: number | undefined;
}) {
  const [{ data: uploads }] = useUploads();
  const openFolder = useContext(PageContext)?.openFolder;
  const deleted = uploads?.some(upload => upload.path === path && upload.deletedAt);
  const Icon = deleted ? FileX : kind === 'folder' ? Folder : CODE_KINDS.has(kind) ? CodeXml : FileText;
  const body = (
    <>
      <span className="grid size-10 shrink-0 place-items-center rounded-[10px] bg-primary/10 text-primary">
        <Icon className="size-3.75" />
      </span>
      <span className="flex min-w-0 flex-col">
        <span className="truncate font-medium text-subheadline">{name}</span>
        <span className="text-footnote text-foreground/53">
          {deleted ? t('File deleted') : attachmentLabel(name, kind, files)}
        </span>
      </span>
    </>
  );
  if (deleted || !openFolder)
    return (
      <div className={cn(CARD, deleted && 'opacity-60')} title={path}>
        {body}
      </div>
    );
  if (kind === 'folder')
    return (
      <button
        type="button"
        className={cn(CARD, 'cursor-pointer hover:bg-muted dark:hover:bg-muted')}
        title={path}
        onClick={() => openFolder(path)}
      >
        {body}
      </button>
    );
  return (
    <WorkspaceFileButton
      path={path}
      label={name}
      className={cn(CARD, 'cursor-pointer hover:bg-muted dark:hover:bg-muted')}
    >
      {body}
    </WorkspaceFileButton>
  );
}
