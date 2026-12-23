import type { UploadListing } from '@mose/protocol';
import { ImageIcon, ImageOff } from 'lucide-react';
import { useMemo, useState } from 'react';
import { LoadError } from '@/components/load-error.tsx';
import type { PageProps } from '@/components/pages.tsx';
import { Empty, EmptyDescription, EmptyMedia } from '@/components/ui/empty';
import { WorkspaceFileButton } from '@/components/workspace-file.tsx';
import { refreshUploads, useUploads } from '@/hooks/use-uploads.ts';
import { useUnavailable } from '@/lib/connection/context.ts';
import { t } from '@/lib/i18n.ts';
import { imageUploads, workFileUrl } from '@/lib/library.ts';
import { cn } from '@/lib/utils';
import { LibraryActions, Loading } from './documents.tsx';
import { UploadActions } from './entries.tsx';
import { LibraryNotConnected, PageLayout } from './layout.tsx';

function imagesIntro(count: number | undefined): string {
  if (count === 1) return t('Images you attach to messages or upload here · {count} image', { count: 1 });
  if (count) return t('Images you attach to messages or upload here · {count} images', { count });
  return t('Images you attach to messages or upload here.');
}

/** Library → Images: the pictures the user attached to messages, newest first; a tile opens the picture. */
export function ImagesView({ compact }: PageProps) {
  const unavailable = useUnavailable('library');
  const [{ data: uploads, error }, retry] = useUploads();
  const images = useMemo(() => (uploads ? imageUploads(uploads) : undefined), [uploads]);
  const again = () => {
    refreshUploads();
    retry();
  };
  if (unavailable) return <LibraryNotConnected title={t('Images')} compact={compact} />;

  return (
    <PageLayout title={t('Images')} compact={compact} width="wide" actions={<LibraryActions onRefresh={again} />}>
      <p className="text-muted-foreground text-subheadline">{imagesIntro(images?.length)}</p>
      {error ? (
        <LoadError reason={error} onRetry={again} />
      ) : images ? (
        <ImageGrid images={images} compact={compact} />
      ) : (
        <Loading />
      )}
    </PageLayout>
  );
}

/** Square tiles of the original pictures (no thumbnails), in the order given. */
export function ImageGrid({ images, compact }: { images: readonly UploadListing[]; compact: boolean }) {
  if (images.length === 0) {
    return (
      <Empty className="py-16">
        <EmptyMedia variant="icon">
          <ImageIcon />
        </EmptyMedia>
        <EmptyDescription>{t('No images yet. Pictures you attach to a message will appear here.')}</EmptyDescription>
      </Empty>
    );
  }
  return (
    <ul className={cn('grid grid-cols-2 gap-3', !compact && 'sm:grid-cols-3 lg:grid-cols-4')}>
      {images.map(image => (
        <li key={image.path} className="group relative">
          <ImageTile image={image} />
          <UploadActions
            upload={image}
            className="absolute top-1.5 right-1.5 bg-background/80 backdrop-blur hover:bg-background"
          />
        </li>
      ))}
    </ul>
  );
}

function ImageTile({ image }: { image: UploadListing }) {
  const [state, setState] = useState<'loading' | 'shown' | 'failed'>('loading');
  return (
    <WorkspaceFileButton
      path={image.path}
      label={image.name}
      className={cn(
        'relative block aspect-square w-full overflow-hidden rounded-2xl border bg-muted outline-none hover:opacity-90 focus-visible:ring-3 focus-visible:ring-ring/50',
        state === 'loading' && 'animate-pulse',
      )}
    >
      {state === 'failed' ? (
        // The file may be gone from the box; the tile still names it.
        <span className="flex size-full flex-col items-center justify-center gap-2 p-3 text-muted-foreground">
          <ImageOff aria-hidden className="size-5" />
          <span className="wrap-anywhere line-clamp-2 text-center text-caption-1">{image.name}</span>
        </span>
      ) : (
        <img
          src={workFileUrl(image.path)}
          alt={image.name}
          loading="lazy"
          decoding="async"
          onLoad={() => setState('shown')}
          onError={() => setState('failed')}
          className={cn('size-full object-cover', state === 'loading' && 'opacity-0')}
        />
      )}
    </WorkspaceFileButton>
  );
}
