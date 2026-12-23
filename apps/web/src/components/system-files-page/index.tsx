import type { SystemFileEntry } from '@mose/protocol';
import { RefreshCw } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { LoadError } from '@/components/load-error.tsx';
import { NotConnected } from '@/components/not-connected.tsx';
import { PageHeader } from '@/components/page-header.tsx';
import { PageFrame } from '@/components/page-layout.tsx';
import type { PageProps } from '@/components/pages.tsx';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { useMinWidth } from '@/hooks/use-min-width.ts';
import { usePage } from '@/hooks/use-page.ts';
import { useRequest } from '@/hooks/use-request.ts';
import { useServices, useSituation } from '@/lib/connection/context.ts';
import { t } from '@/lib/i18n.ts';
import { ancestors, buildTree } from '@/lib/system-files.ts';
import { cn } from '@/lib/utils';
import { FileTree } from './file-tree.tsx';
import { FileView } from './file-view.tsx';

/** System Files: the memory tree on the left, the chosen file on the right (one at a time when narrow). */
export function SystemFilesPage({ compact }: PageProps) {
  const { session } = useServices();
  const files = session.domains.systemFiles;
  const { file: requested, fileSeq } = usePage();
  const wide = useMinWidth(900) && !compact;
  const offline = useSituation().blocked.actions;
  const [{ data: listing, error, unavailable }, , refresh] = useRequest<{
    folders: string[];
    files: SystemFileEntry[];
  }>(offline ? undefined : () => files.list(), [files, offline]);
  const [selected, setSelected] = useState<string | undefined>(requested);
  const [open, setOpen] = useState(() => new Set(requested ? ancestors(requested) : []));
  // Refresh reads the open file again too (a draft in it stays).
  const [reloads, setReloads] = useState(0);
  const reload = () => {
    refresh();
    setReloads(count => count + 1);
  };

  // Search (or another page) asked for a file: select it and open its folders.
  // biome-ignore lint/correctness/useExhaustiveDependencies: fileSeq is the trigger; asking again for the same file selects it again
  useEffect(() => {
    if (!requested) return;
    setSelected(requested);
    setOpen(previous => new Set([...previous, ...ancestors(requested)]));
  }, [requested, fileSeq]);

  const tree = useMemo(() => (listing ? buildTree(listing.folders, listing.files) : []), [listing]);
  const toggle = (path: string) =>
    setOpen(previous => {
      const next = new Set(previous);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });

  if (unavailable)
    return (
      <PageFrame label={t('System files')} compact={compact}>
        <PageHeader title={t('System files')} />
        <NotConnected className="flex-1" />
      </PageFrame>
    );

  // Wide: tree and file side by side. Narrow: the tree, or the chosen file with a way back.
  const showTree = wide || !selected;

  return (
    <PageFrame label={t('System files')} compact={compact}>
      <PageHeader title={t('System files')}>
        <Button
          variant="ghost"
          size="icon"
          className="rounded-full text-muted-foreground"
          aria-label={t('Refresh')}
          title={t('Refresh')}
          disabled={offline}
          onClick={reload}
        >
          <RefreshCw />
        </Button>
      </PageHeader>
      <div className="flex min-h-0 flex-1 border-t">
        {showTree && (
          <nav
            aria-label={t('Files')}
            className={cn('flex min-h-0 flex-col', wide ? 'w-72 shrink-0 border-r' : 'flex-1')}
          >
            <ScrollArea className="min-h-0 flex-1">
              <div className="flex flex-col gap-2 p-2">
                <p className="px-2 text-caption-1 text-muted-foreground leading-relaxed">
                  {t(
                    'The agent’s memory files. You can view them and edit most directly; every save is recorded in version history.',
                  )}
                </p>
                {error && <LoadError reason={error} onRetry={refresh} />}
                {/* Offline nothing is asked and the tree stays empty: the status line under the agent's name says why. */}
                {!listing && !error && !offline && (
                  <p className="px-2 text-muted-foreground text-subheadline">{t('Loading…')}</p>
                )}
                <FileTree nodes={tree} open={open} onToggle={toggle} selected={selected} onSelect={setSelected} />
              </div>
            </ScrollArea>
          </nav>
        )}
        {selected && (
          <FileView
            key={selected}
            path={selected}
            reloadSeq={reloads}
            onSaved={refresh}
            onBack={wide ? undefined : () => setSelected(undefined)}
          />
        )}
        {!selected && wide && (
          <div className="grid flex-1 place-items-center text-muted-foreground text-subheadline">
            {t('Select a file on the left to view it')}
          </div>
        )}
      </div>
    </PageFrame>
  );
}
