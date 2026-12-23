import { ChevronRight, FileJson, FileText, Folder, FolderOpen, Lock } from 'lucide-react';
import { ago } from '@/lib/chat/topics.ts';
import { t } from '@/lib/i18n.ts';
import type { FileNode } from '@/lib/system-files.ts';
import { cn } from '@/lib/utils';

/** Each level indents by this many pixels. */
const INDENT = 14;

interface TreeProps {
  open: Set<string>;
  onToggle(path: string): void;
  selected: string | undefined;
  onSelect(path: string): void;
}

/** The memory folder as a collapsible tree; folders open in place, files open on the right. */
export function FileTree({ nodes, depth = 0, ...treeProps }: TreeProps & { nodes: FileNode[]; depth?: number }) {
  return (
    <ul>
      {nodes.map(node =>
        node.kind === 'folder' ? (
          <FolderRow key={node.path} node={node} depth={depth} {...treeProps} />
        ) : (
          <FileRow
            key={node.path}
            node={node}
            depth={depth}
            selected={treeProps.selected}
            onSelect={treeProps.onSelect}
          />
        ),
      )}
    </ul>
  );
}

type FolderNode = Extract<FileNode, { kind: 'folder' }>;
type FileLeaf = Extract<FileNode, { kind: 'file' }>;

function FolderRow({ node, depth, ...treeProps }: TreeProps & { node: FolderNode; depth: number }) {
  const expanded = treeProps.open.has(node.path);
  const Icon = expanded ? FolderOpen : Folder;

  return (
    <li>
      <button
        type="button"
        onClick={() => treeProps.onToggle(node.path)}
        aria-expanded={expanded}
        style={{ paddingLeft: depth * INDENT + 8 }}
        className="flex w-full items-center gap-1.5 rounded-md py-1.5 pr-2 text-left text-subheadline hover:bg-accent"
      >
        <ChevronRight
          className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', expanded && 'rotate-90')}
        />
        <Icon className="size-4 shrink-0 text-muted-foreground" />
        <span className="truncate">{node.name}</span>
        {node.children.length === 0 && (
          <span className="ml-auto text-caption-1 text-muted-foreground">{t('Empty')}</span>
        )}
      </button>
      {expanded && node.children.length > 0 && <FileTree nodes={node.children} depth={depth + 1} {...treeProps} />}
    </li>
  );
}

interface FileRowProps {
  node: FileLeaf;
  depth: number;
  selected: string | undefined;
  onSelect(path: string): void;
}

function FileRow({ node, depth, selected, onSelect }: FileRowProps) {
  const current = selected === node.path;
  const Icon = node.entry.format === 'json' ? FileJson : FileText;

  return (
    <li>
      <button
        type="button"
        onClick={() => onSelect(node.path)}
        aria-current={current ? 'true' : undefined}
        style={{ paddingLeft: depth * INDENT + 26 }}
        className={cn(
          'flex w-full items-center gap-1.5 rounded-md py-1.5 pr-2 text-left text-subheadline hover:bg-accent',
          current && 'bg-accent font-medium',
        )}
      >
        <Icon className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate">{node.name}</span>
        {node.entry.readOnly && <Lock className="size-3 shrink-0 text-muted-foreground" aria-label={t('Read-only')} />}
        <span className="shrink-0 text-caption-1 text-muted-foreground">{ago(node.entry.modifiedAt)}</span>
      </button>
    </li>
  );
}
