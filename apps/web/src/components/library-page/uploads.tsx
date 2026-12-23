import type { UploadListing } from '@mose/protocol';
import { ArrowLeft, ChevronRight, File, Folder, FolderOpen, type LucideIcon } from 'lucide-react';
import { useMemo, useState } from 'react';
import { LoadError } from '@/components/load-error.tsx';
import type { PageProps } from '@/components/pages.tsx';
import { Button } from '@/components/ui/button';
import { Empty, EmptyDescription, EmptyMedia } from '@/components/ui/empty';
import { WorkspaceFileButton } from '@/components/workspace-file.tsx';
import { usePage } from '@/hooks/use-page.ts';
import { refreshUploads, useUploads } from '@/hooks/use-uploads.ts';
import { formatSize } from '@/lib/chat/attachments.ts';
import { useUnavailable } from '@/lib/connection/context.ts';
import { t } from '@/lib/i18n.ts';
import {
  type EntrySort,
  type FolderNode,
  folderTree,
  sortEntries,
  type UploadCategory,
  uploadEntry,
  uploadsIn,
} from '@/lib/library.ts';
import { cn } from '@/lib/utils';
import { LibraryActions, Loading } from './documents.tsx';
import { EntryRow, SortSelect, UploadActions } from './entries.tsx';
import { LibraryNotConnected, PageLayout } from './layout.tsx';

type ListCategory = Extract<UploadCategory, 'folders' | 'other' | 'videos' | 'audio'>;
const copy: Record<ListCategory, { title: string; intro: string; empty: string }> = {
  folders: {
    title: t('Folders'),
    intro: t('Folders you uploaded, with their files as they were.'),
    empty: t('No folders yet. Upload one here, or attach one to a message.'),
  },
  other: {
    title: t('Other files'),
    intro: t('Files of other types you uploaded, kept exactly as sent.'),
    empty: t('No other files yet.'),
  },
  videos: {
    title: t('Videos'),
    intro: t('Videos you uploaded.'),
    empty: t('No videos yet.'),
  },
  audio: {
    title: t('Audio'),
    intro: t('Audio files you uploaded.'),
    empty: t('No audio yet.'),
  },
};

/** Library → Folders, Other files, Videos or Audio: that category's uploads as a sortable list; a folder opens its files. */
export function UploadsView({ category, compact }: PageProps & { category: ListCategory }) {
  const { folder } = usePage();
  const unavailable = useUnavailable('library');
  const [{ data: uploads, error }, retry] = useUploads();
  const [sort, setSort] = useState<EntrySort>('modified');
  const entries = useMemo(
    () => (uploads ? sortEntries(uploadsIn(uploads, category).map(uploadEntry), sort) : undefined),
    [uploads, category, sort],
  );
  const again = () => {
    refreshUploads();
    retry();
  };
  const { title, intro, empty } = copy[category];
  if (unavailable) return <LibraryNotConnected title={title} compact={compact} />;
  const open = category === 'folders' && folder ? uploads?.find(upload => upload.path === folder) : undefined;
  if (open) return <FolderView folder={open} compact={compact} />;

  return (
    <PageLayout title={title} compact={compact} width="wide" actions={<LibraryActions onRefresh={again} />}>
      <div className="flex flex-wrap items-center gap-2">
        <p className="mr-auto text-muted-foreground text-subheadline">{intro}</p>
        {entries && entries.length > 1 && <SortSelect value={sort} onChange={setSort} />}
      </div>
      {error ? (
        <LoadError reason={error} onRetry={again} />
      ) : entries ? (
        entries.length === 0 ? (
          <Empty className="py-16">
            <EmptyMedia variant="icon">
              <Folder />
            </EmptyMedia>
            <EmptyDescription>{empty}</EmptyDescription>
          </Empty>
        ) : (
          <ul className="flex flex-col">
            {entries.map(entry => (
              <li key={entry.key}>
                <EntryRow entry={entry} compact={compact} />
              </li>
            ))}
          </ul>
        )
      ) : (
        <Loading />
      )}
    </PageLayout>
  );
}

/**
 * An uploaded folder's files as a tree (folders first, then files, A–Z); a file opens in the workspace preview. A
 * folder uploaded before its files were recorded says so. Deleted, it says that instead.
 */
function FolderView({ folder, compact }: PageProps & { folder: UploadListing }) {
  const { openFolder } = usePage();
  const tree = useMemo(() => (folder.members ? folderTree(folder.members) : undefined), [folder.members]);
  const count = folder.files ?? folder.members?.length;
  return (
    <PageLayout
      title={folder.name}
      compact={compact}
      width="wide"
      actions={!folder.deletedAt && <UploadActions upload={folder} className="opacity-100" />}
    >
      <div className="flex items-center gap-2">
        <Button variant="ghost" size="sm" className="-ml-2 rounded-full" onClick={() => openFolder(undefined)}>
          <ArrowLeft />
          {t('Folders')}
        </Button>
        <span className="text-muted-foreground text-subheadline">
          {[
            count !== undefined ? t('{count} files', { count }) : '',
            folder.size !== undefined ? formatSize(folder.size) : '',
          ]
            .filter(Boolean)
            .join(' · ')}
        </span>
      </div>
      {folder.deletedAt ? (
        <p className="py-8 text-center text-muted-foreground text-subheadline">{t('This folder was deleted.')}</p>
      ) : tree ? (
        <ul className="flex flex-col">
          {tree.map(node => (
            <TreeNode key={node.path} node={node} root={folder.path} depth={0} />
          ))}
        </ul>
      ) : (
        <p className="py-8 text-center text-muted-foreground text-subheadline">
          {t(
            'The file list of this folder was not recorded when it was uploaded. The agent can still read it at {path}.',
            {
              path: folder.path,
            },
          )}
        </p>
      )}
    </PageLayout>
  );
}

/** One line of the tree: a subfolder (open or closed, its files below it) or a file that opens in the preview. */
function TreeNode({ node, root, depth }: { node: FolderNode; root: string; depth: number }) {
  const [open, setOpen] = useState(depth === 0);
  const indent = { paddingInlineStart: `${depth * 20 + 8}px` };
  const row = 'flex h-10 w-full cursor-pointer items-center gap-2 rounded-xl pe-2 text-left hover:bg-foreground/4';
  if (node.children) {
    const Icon: LucideIcon = open ? FolderOpen : Folder;
    return (
      <li>
        <button type="button" className={row} style={indent} onClick={() => setOpen(!open)} aria-expanded={open}>
          <ChevronRight
            className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')}
          />
          <Icon className="size-4 shrink-0 text-muted-foreground" />
          <span className="truncate text-body">{node.name}</span>
        </button>
        {open && (
          <ul className="flex flex-col">
            {node.children.map(child => (
              <TreeNode key={child.path} node={child} root={root} depth={depth + 1} />
            ))}
          </ul>
        )}
      </li>
    );
  }
  return (
    <li>
      <WorkspaceFileButton path={`${root}/${node.path}`} label={node.name} className={row}>
        <span className="shrink-0" style={{ width: `${depth * 20 + 8 + 14}px` }} />
        <File className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate text-body">{node.name}</span>
        <span className="shrink-0 text-footnote text-muted-foreground tabular-nums">
          {node.size !== undefined ? formatSize(node.size) : ''}
        </span>
      </WorkspaceFileButton>
    </li>
  );
}
