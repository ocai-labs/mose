import type { SystemFileEntry } from '@mose/protocol';
import { FileText } from 'lucide-react';
import { useMemo } from 'react';
import { LoadError } from '@/components/load-error.tsx';
import { NotConnected } from '@/components/not-connected.tsx';
import { SectionHeading } from '@/components/section-heading.tsx';
import { usePage } from '@/hooks/use-page.ts';
import { useRequest } from '@/hooks/use-request.ts';
import { forgetUploads, useUploads } from '@/hooks/use-uploads.ts';
import { useAppState, useServices, useUnavailable } from '@/lib/connection/context.ts';
import { t } from '@/lib/i18n.ts';
import { filterDocs, filterFiles, filterUploads, uploadCategory, uploadEntry } from '@/lib/library.ts';
import { DocList, Loading, useDocs } from './documents.tsx';
import { EntryRow } from './entries.tsx';
import { ImageGrid } from './images.tsx';
import { PageLayout } from './layout.tsx';

/** The system files, for the search: asked for when the page is online. */
function useSystemFiles() {
  const { session } = useServices();
  const online = useAppState(state => state.link === 'open');
  return useRequest<{ folders: string[]; files: SystemFileEntry[] }>(
    online ? () => session.domains.systemFiles.list() : undefined,
    [session, online],
  );
}

/**
 * Every Library section's matches, grouped by section: Documents (title and summary), uploaded files and folders
 * (name), Images (name), then System files (path). A part the host has not built yet is left out; with none built,
 * the empty state.
 */
export function SearchResults({ query, compact }: { query: string; compact: boolean }) {
  const [docs, , retryDocs] = useDocs();
  const [listing, , retryFiles] = useSystemFiles();
  const [uploads, retryUploads] = useUploads();
  const docHits = useMemo(() => (docs.data ? filterDocs(docs.data, query) : []), [docs.data, query]);
  const fileHits = useMemo(() => (listing.data ? filterFiles(listing.data.files, query) : []), [listing.data, query]);
  const uploadHits = useMemo(() => (uploads.data ? filterUploads(uploads.data, query) : []), [uploads.data, query]);
  const imageHits = uploadHits.filter(upload => uploadCategory(upload) === 'images');
  const fileUploads = uploadHits.filter(upload => uploadCategory(upload) !== 'images');
  const library = useUnavailable('library');
  const systemFiles = useUnavailable('systemFiles');
  const parts = [
    { ...docs, unavailable: library },
    { ...listing, unavailable: systemFiles },
    { ...uploads, unavailable: library },
  ];
  const pending = parts.some(part => !part.data && !part.error && !part.unavailable);
  const failed = parts.some(part => part.error);
  const nothing = docHits.length === 0 && uploadHits.length === 0 && fileHits.length === 0;

  if (library && systemFiles)
    return (
      <PageLayout title={t('Search results')} compact={compact} width="wide">
        <NotConnected className="py-16" />
      </PageLayout>
    );
  return (
    <PageLayout title={t('Search results')} compact={compact} width="wide">
      {docs.error && <LoadError reason={docs.error} onRetry={retryDocs} />}
      {listing.error && <LoadError reason={listing.error} onRetry={retryFiles} />}
      {uploads.error && (
        <LoadError
          reason={uploads.error}
          onRetry={() => {
            forgetUploads();
            retryUploads();
          }}
        />
      )}
      {docHits.length > 0 && (
        <section className="flex flex-col gap-3">
          <SectionHeading>{t('Documents')}</SectionHeading>
          <DocList docs={docHits} filter="" compact={compact} />
        </section>
      )}
      {fileUploads.length > 0 && (
        <section className="flex flex-col gap-1">
          <SectionHeading>{t('Uploads')}</SectionHeading>
          <ul className="flex flex-col">
            {fileUploads.map(upload => (
              <li key={upload.path}>
                <EntryRow entry={uploadEntry(upload)} compact={compact} />
              </li>
            ))}
          </ul>
        </section>
      )}
      {imageHits.length > 0 && (
        <section className="flex flex-col gap-3">
          <SectionHeading>{t('Images')}</SectionHeading>
          <ImageGrid images={imageHits} compact={compact} />
        </section>
      )}
      <SystemFileHits files={fileHits} />
      {pending && !failed && <Loading />}
      {!pending && nothing && !failed && (
        <p className="py-8 text-center text-muted-foreground text-subheadline">
          {t('Nothing in the Library matches “{query}”', { query })}
        </p>
      )}
    </PageLayout>
  );
}

/** System files whose path matches: a click opens it in Library → System files. */
function SystemFileHits({ files }: { files: readonly SystemFileEntry[] }) {
  const { openFile } = usePage();
  if (files.length === 0) return null;
  return (
    <section className="flex flex-col gap-1">
      <SectionHeading>{t('System files')}</SectionHeading>
      <ul className="flex flex-col">
        {files.map(file => (
          <li key={file.path}>
            <button
              type="button"
              onClick={() => openFile(file.path)}
              className="flex h-10 w-full items-center gap-2 rounded-xl px-2 text-left hover:bg-foreground/4"
            >
              <FileText className="size-4.5 shrink-0 text-muted-foreground" />
              <span className="truncate">{file.path}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
