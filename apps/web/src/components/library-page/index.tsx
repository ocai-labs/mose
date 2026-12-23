import type { PageProps } from '@/components/pages.tsx';
import { SystemFilesPage } from '@/components/system-files-page/index.tsx';
import { usePage } from '@/hooks/use-page.ts';
import { DocumentsView } from './documents.tsx';
import { ImagesView } from './images.tsx';
import { SearchResults } from './search-results.tsx';
import { UploadsView } from './uploads.tsx';

/** The Library's Main: what its navigation (Side) picked, or the search results while its search box holds words. */
export function LibraryPage({ compact }: PageProps) {
  const { section, query } = usePage();
  const words = query.trim();
  if (words) return <SearchResults query={words} compact={compact} />;
  if (section === 'files') return <SystemFilesPage compact={compact} />;
  if (section === 'images') return <ImagesView compact={compact} />;
  if (section === 'folders' || section === 'other' || section === 'videos' || section === 'audio')
    return <UploadsView key={section} category={section} compact={compact} />;
  return <DocumentsView compact={compact} />;
}
