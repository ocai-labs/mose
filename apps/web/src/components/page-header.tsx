import { PanelLeft } from 'lucide-react';
import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { useSidebar } from '@/components/ui/sidebar';
import { t } from '@/lib/i18n.ts';
import { cn } from '@/lib/utils';

/**
 * A page's top bar: on a phone the button that opens the sidebar sheet, the title, the page's actions. The agent panel
 * is the Chat page's.
 */
export function PageHeader({ title, children }: { title: string; children?: ReactNode }) {
  const left = useSidebar();
  return (
    <header className="flex h-14 shrink-0 items-center gap-2 px-3">
      {left.isMobile && (
        <Button variant="ghost" className="rounded-full text-muted-foreground" onClick={left.toggleSidebar}>
          <PanelLeft />
          {t('Chat')}
        </Button>
      )}
      <h1 className={cn('min-w-0 truncate font-medium text-body', !left.isMobile && 'pl-2')}>{title}</h1>
      <span className="flex-1" />
      {children}
    </header>
  );
}
