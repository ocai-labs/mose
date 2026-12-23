// What each page puts in the shell's slots: Rail | Side | Main | Browser | Panel. Pure; the shell (components/shell/)
// lays the slots out from it.
import type { PageId } from '@/components/pages.tsx';

/** What the Side column holds: the page's own navigation (the conversation list, the Library's). */
export type SideContent = 'conversations' | 'library';

export interface Layout {
  /** The chat fills Main (the Chat page), or the page does. */
  main: 'chat' | 'page';
  /** What Side holds on this page; null: no Side, only the rail. */
  side: SideContent | null;
  /** The agent panel belongs to the Chat page only. */
  panel: boolean;
}

const CHAT: Layout = { main: 'chat', side: 'conversations', panel: true };
/** The Library's navigation stays open beside it (folded only beside the browser). */
const LIBRARY: Layout = { main: 'page', side: 'library', panel: false };
const PAGE: Layout = { main: 'page', side: null, panel: false };

export function layoutFor(route: { page: PageId }): Layout {
  if (route.page === 'chat') return CHAT;
  if (route.page === 'library') return LIBRARY;
  return PAGE;
}
