import { RotateCw, TriangleAlert } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { t } from '@/lib/i18n.ts';
import { cn } from '@/lib/utils';

/**
 * The one "Couldn't load this" for pages and documents, in the iOS app's LoadStatus look:
 * centered, a warning icon, the reason in muted text, and Retry, which asks again.
 */
export function LoadError({
  reason,
  onRetry,
  className,
}: {
  reason?: string | undefined;
  onRetry(): void;
  className?: string;
}) {
  return (
    <div role="alert" className={cn('flex flex-col items-center gap-2 px-8 py-10 text-center', className)}>
      <TriangleAlert aria-hidden="true" className="size-8 text-destructive" strokeWidth={1.5} />
      <p className="font-medium text-muted-foreground">{t("Couldn't load this")}</p>
      {reason && <p className="wrap-anywhere max-w-md text-muted-foreground/80 text-subheadline">{reason}</p>}
      <Button variant="outline" size="sm" className="mt-2 rounded-full" onClick={onRetry}>
        <RotateCw />
        {t('Retry')}
      </Button>
    </div>
  );
}
