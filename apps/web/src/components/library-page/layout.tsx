import type { VariantProps } from 'class-variance-authority';
import type { ReactNode } from 'react';
import { NotConnected } from '@/components/not-connected.tsx';
import { PageHeader } from '@/components/page-header.tsx';
import { PageFrame, pageColumn } from '@/components/page-layout.tsx';
import { ScrollArea } from '@/components/ui/scroll-area';
import { useAppState } from '@/lib/connection/context.ts';
import { cn } from '@/lib/utils';

type PageWidth = NonNullable<VariantProps<typeof pageColumn>['width']>;

interface PageLayoutProps {
  title: string;
  compact: boolean;
  width?: PageWidth;
  actions?: ReactNode;
  children: ReactNode;
}

/** A Library view in the main area: the top bar with the view's actions, then one scrolling column. */
export function PageLayout({ title, compact, width = 'narrow', actions, children }: PageLayoutProps) {
  return (
    <PageFrame label={title} compact={compact}>
      <PageHeader title={title}>{actions}</PageHeader>
      <ScrollArea className="min-h-0 flex-1">
        <div className={cn(pageColumn({ width, compact }), 'flex flex-col gap-4 pt-2 pb-10')}>{children}</div>
      </ScrollArea>
    </PageFrame>
  );
}

/** A Library view while the host has not built the Library yet: its title over the empty state. */
export function LibraryNotConnected({ title, compact }: { title: string; compact: boolean }) {
  return (
    <PageLayout title={title} compact={compact} width="wide">
      <NotConnected className="py-16" />
    </PageLayout>
  );
}

/** The time zone the user picked in Settings; undefined means the browser's own. */
export const useZone = (): string | undefined => useAppState(state => state.settings.state?.timeZone);
