import type { DocListing } from '@mose/protocol';
import { FileText, RefreshCw } from 'lucide-react';
import { useMemo, useState } from 'react';
import { LoadError } from '@/components/load-error.tsx';
import type { PageProps } from '@/components/pages.tsx';
import { SectionHeading } from '@/components/section-heading.tsx';
import { Button } from '@/components/ui/button';
import { Empty, EmptyDescription, EmptyMedia } from '@/components/ui/empty';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { usePage } from '@/hooks/use-page.ts';
import { useRequest } from '@/hooks/use-request.ts';
import { refreshUploads, useUploads } from '@/hooks/use-uploads.ts';
import { whenLabel } from '@/lib/chat/schedule.ts';
import { useAppState, useServices, useSituation, useUnavailable } from '@/lib/connection/context.ts';
import { t } from '@/lib/i18n.ts';
import {
  docEntry,
  type EntrySort,
  type EntrySource,
  filterDocs,
  type LibraryEntry,
  sortEntries,
  uploadEntry,
  uploadsIn,
} from '@/lib/library.ts';
import { cn } from '@/lib/utils';
import { EntryCard, EntryRow, SortSelect } from './entries.tsx';
import { LibraryNotConnected, PageLayout, useZone } from './layout.tsx';
import { LibraryUpload } from './upload-button.tsx';

/** The agent's documents, newest first; asked for when the page is online (a reconnect asks again). */
export function useDocs() {
  const { session } = useServices();
  const online = useAppState(state => state.link === 'open');
  return useRequest<DocListing[]>(online ? () => session.domains.library.listDocs() : undefined, [session, online]);
}

/** Refresh and Upload, at the top right of every Library category. */
export function LibraryActions({ onRefresh }: { onRefresh(): void }) {
  const offline = useSituation().blocked.actions;
  return (
    <span className="flex items-center gap-1">
      <LibraryUpload />
      <Button
        variant="ghost"
        size="icon"
        className="rounded-full text-muted-foreground"
        aria-label={t('Refresh')}
        title={t('Refresh')}
        disabled={offline}
        onClick={onRefresh}
      >
        <RefreshCw />
      </Button>
    </span>
  );
}

/** While nothing has come yet: "Loading…", or nothing offline (the status line under the agent's name says why). */
export function Loading() {
  const offline = useSituation().blocked.actions;
  return offline ? null : <p className="py-8 text-center text-muted-foreground text-subheadline">{t('Loading…')}</p>;
}

const RECENT = 6;
const sourceLabels: Record<EntrySource, string> = {
  all: t('All'),
  agent: t('By the agent'),
  upload: t('Uploaded by me'),
};

function documentsIntro(entries: readonly LibraryEntry[] | undefined): string {
  if (entries?.length === 1)
    return t('Documents the agent wrote and documents you uploaded · {count} document', { count: 1 });
  if (entries)
    return t('Documents the agent wrote and documents you uploaded · {count} documents', { count: entries.length });
  return t('Documents the agent wrote and documents you uploaded.');
}

/**
 * Library → Documents: the agent's Markdown documents and the documents the user uploaded (PDF, Office, text of any
 * kind). Recent shows the newest few as cards; All documents lists them all, filtered by who made them and sorted as
 * picked. An upload or a reconnect refreshes it.
 */
export function DocumentsView({ compact }: PageProps) {
  const unavailable = useUnavailable('library');
  const [{ data: docs, error }, , retry] = useDocs();
  const [{ data: uploads, error: uploadsError }, retryUploads] = useUploads();
  const entries = useMemo(
    () => (docs && uploads ? [...docs.map(docEntry), ...uploadsIn(uploads, 'documents').map(uploadEntry)] : undefined),
    [docs, uploads],
  );
  const again = () => {
    retry();
    refreshUploads();
    retryUploads();
  };
  if (unavailable) return <LibraryNotConnected title={t('Documents')} compact={compact} />;
  const failed = error || uploadsError;

  return (
    <PageLayout title={t('Documents')} compact={compact} width="wide" actions={<LibraryActions onRefresh={again} />}>
      <p className="text-muted-foreground text-subheadline">{documentsIntro(entries)}</p>
      {failed ? (
        <LoadError reason={failed} onRetry={again} />
      ) : entries ? (
        entries.length === 0 ? (
          <Empty className="py-16">
            <EmptyMedia variant="icon">
              <FileText />
            </EmptyMedia>
            <EmptyDescription>
              {t('No documents yet. Ask the agent to write a longer summary, comparison, or plan, or upload your own.')}
            </EmptyDescription>
          </Empty>
        ) : (
          <DocumentLists entries={entries} compact={compact} />
        )
      ) : (
        <Loading />
      )}
    </PageLayout>
  );
}

/** Recent as cards, then All documents as rows with who made them and the order picked. */
function DocumentLists({ entries, compact }: { entries: LibraryEntry[]; compact: boolean }) {
  const [sort, setSort] = useState<EntrySort>('modified');
  const [source, setSource] = useState<EntrySource>('all');
  const recent = useMemo(() => sortEntries(entries, 'modified').slice(0, RECENT), [entries]);
  const all = useMemo(
    () =>
      sortEntries(
        entries.filter(entry => source === 'all' || entry.source === source),
        sort,
      ),
    [entries, source, sort],
  );
  return (
    <>
      <section className="flex flex-col gap-3">
        <SectionHeading>{t('Recent')}</SectionHeading>
        <ul className={cn('grid gap-3', !compact && 'sm:grid-cols-2 lg:grid-cols-3')}>
          {recent.map(entry => (
            <li key={entry.key}>
              <EntryCard entry={entry} />
            </li>
          ))}
        </ul>
      </section>
      <section className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <SectionHeading className="mr-auto">{t('All documents')}</SectionHeading>
          <ToggleGroup
            aria-label={t('Show')}
            value={[source]}
            onValueChange={next => {
              if (next[0]) setSource(next[0] as EntrySource);
            }}
            className="gap-0 rounded-full bg-foreground/8 p-0.5"
          >
            {(Object.keys(sourceLabels) as EntrySource[]).map(key => (
              <ToggleGroupItem
                key={key}
                value={key}
                className="h-7 rounded-full px-3 text-footnote text-muted-foreground hover:bg-transparent hover:text-foreground aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-sm"
              >
                {sourceLabels[key]}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <SortSelect value={sort} onChange={setSort} />
        </div>
        {all.length === 0 ? (
          <p className="py-8 text-center text-muted-foreground text-subheadline">{t('Nothing here yet.')}</p>
        ) : (
          <ul className="flex flex-col">
            {all.map(entry => (
              <li key={entry.key}>
                <EntryRow entry={entry} compact={compact} />
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

export function DocList({ docs, filter, compact }: { docs: DocListing[]; filter: string; compact: boolean }) {
  const shown = useMemo(() => filterDocs(docs, filter), [docs, filter]);

  if (docs.length === 0) {
    return (
      <Empty className="py-16">
        <EmptyMedia variant="icon">
          <FileText />
        </EmptyMedia>
        <EmptyDescription>
          {t('No documents yet. Ask the agent to write a longer summary, comparison, or plan and it will appear here.')}
        </EmptyDescription>
      </Empty>
    );
  }
  if (shown.length === 0) {
    return (
      <p className="py-8 text-center text-muted-foreground text-subheadline">
        {t('No documents match “{filter}”', { filter })}
      </p>
    );
  }

  return (
    <ul className={cn('grid gap-3', !compact && 'sm:grid-cols-2 lg:grid-cols-3')}>
      {shown.map(doc => (
        <li key={doc.docId}>
          <DocTile doc={doc} />
        </li>
      ))}
    </ul>
  );
}

function DocTile({ doc }: { doc: DocListing }) {
  const zone = useZone();
  const { openDoc } = usePage();

  return (
    <button
      type="button"
      onClick={() => openDoc(doc.docId, doc.title)}
      className="flex h-full w-full flex-col gap-2 rounded-2xl border bg-card p-4 text-left hover:bg-accent/50"
    >
      <span className="flex items-start gap-2">
        <FileText className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <span className="wrap-anywhere min-w-0 flex-1 font-medium text-body">{doc.title}</span>
      </span>
      <span className="wrap-anywhere line-clamp-3 min-h-[3lh] text-muted-foreground text-subheadline">
        {doc.summary || t('(No summary)')}
      </span>
      <span className="mt-auto flex flex-wrap items-center gap-x-2 gap-y-1 text-caption-1 text-muted-foreground">
        <span>{whenLabel(doc.updatedAt, zone)}</span>
      </span>
    </button>
  );
}
