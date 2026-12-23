import { Unplug } from 'lucide-react';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { t } from '@/lib/i18n.ts';
import { cn } from '@/lib/utils';

/**
 * What a page or settings card shows when the host has not built its part yet (it answered `unavailable`,
 * lib/connection/domain.ts): an empty state, not an error, and nothing to retry.
 */
export function NotConnected({ className }: { className?: string }) {
  return (
    <Empty className={cn('border-0', className)}>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <Unplug />
        </EmptyMedia>
        <EmptyTitle>{t('Not connected yet')}</EmptyTitle>
        <EmptyDescription>{t('This feature is not connected yet.')}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}
