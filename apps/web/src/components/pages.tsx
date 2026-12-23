// The pages the icon rail switches between (System files is a Library section). Add a page here: it gets a rail entry,
// a phone-sheet entry and the middle column. 'chat' is the conversation view itself (ChatView), so it has no component.
import { LibraryBig, Lightbulb, type LucideIcon, MessageCircle, Target } from 'lucide-react';
import type { ComponentType } from 'react';
import { t } from '@/lib/i18n.ts';
import { GoalsPage } from './goals-page/index.tsx';
import { IdeasPage } from './ideas-page/index.tsx';
import { LibraryPage } from './library-page/index.tsx';

/** compact: the browser split view is open, so the page has the narrow left column. */
export interface PageProps {
  compact: boolean;
}
export interface PageDef {
  id: string;
  label: string;
  icon: LucideIcon;
  component?: ComponentType<PageProps>;
}

// The order: Ideas, Goals, Library after the chat.
export const PAGES = [
  { id: 'chat', label: t('Chat'), icon: MessageCircle },
  { id: 'ideas', label: t('Ideas'), icon: Lightbulb, component: IdeasPage },
  { id: 'goals', label: t('Goals'), icon: Target, component: GoalsPage },
  { id: 'library', label: t('Library'), icon: LibraryBig, component: LibraryPage },
] as const satisfies readonly PageDef[];

export type PageId = (typeof PAGES)[number]['id'];
export const pageById = (id: PageId): PageDef => PAGES.find(page => page.id === id)!;
