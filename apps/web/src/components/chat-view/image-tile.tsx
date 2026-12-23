import { X } from 'lucide-react';
import { Spinner } from '@/components/ui/spinner';
import { t } from '@/lib/i18n.ts';
import { cn } from '@/lib/utils';

const TILE = 'relative h-22 w-29.25 shrink-0 overflow-hidden rounded-[18px]';

/** An image waiting in the composer, as a tile: the picture fills it; the × is a 20px dark circle at its top right. */
export function ImageTile({ src, onRemove }: { src: string; onRemove(): void }) {
  return (
    <div className={cn(TILE, 'bg-foreground/12')}>
      <img src={src} alt={t('Image to send')} className="size-full object-cover" />
      <button
        type="button"
        aria-label={t('Remove image')}
        title={t('Remove attachment')}
        onClick={onRemove}
        className="absolute top-1.5 right-1.5 grid size-5 place-items-center rounded-full bg-[rgb(56_56_56/0.8)] text-white hover:bg-[rgb(56_56_56)]"
      >
        <X className="size-2.75" />
      </button>
    </div>
  );
}

/** An image still being read or resized. */
export function PreparingTile() {
  return (
    <div
      role="status"
      aria-label={t('Preparing attachment')}
      className={cn(TILE, 'grid place-items-center bg-foreground/12')}
    >
      <Spinner />
    </div>
  );
}
