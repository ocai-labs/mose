import { createContext, useContext } from 'react';
import type { PageId } from '@/components/pages.tsx';
import type { SettingsPage } from '@/components/settings/index.tsx';
import type { LibrarySection } from '@/lib/navigation.ts';

/** Page navigation, the shared document viewer and the search palette. */
export interface PageApi {
  page: PageId;
  /** The Library section, and what its search box holds. */
  section: LibrarySection;
  query: string;
  /** The system file System files should show (set by openFile). */
  file?: string;
  fileSeq?: number;
  /** The uploaded folder Library → Folders shows (set by openFolder). */
  folder?: string;
  go(page: PageId): void;
  openSection(section: LibrarySection): void;
  setQuery(query: string): void;
  openFile(path: string): void;
  /** Library → Folders at that uploaded folder's files; undefined goes back to the list of folders. */
  openFolder(path: string | undefined): void;
  openDoc(docId: string, title: string): void;
  openSearch(): void;
  /** Opens Settings on that page. */
  openSettings(page?: SettingsPage): void;
}

export const PageContext = createContext<PageApi | null>(null);
export const usePage = () => useContext(PageContext)!;
