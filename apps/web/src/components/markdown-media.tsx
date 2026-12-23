// A picture in Markdown (a reply, a document): a web picture, an inline data image, or a picture in the workspace (one
// the agent made with image_generate, say), which the host serves from /api/work/file as an image only. A web picture
// waits for a click and comes through the host: its address could carry the chat's words to whoever wrote it.
import { Image as ImageIcon, ImageOff } from 'lucide-react';
import { useContext, useState } from 'react';
import { t } from '@/lib/i18n.ts';
import { workFileUrl } from '@/lib/library.ts';
import { webPicturePath } from '@/lib/link-image.ts';
import { workspaceReference } from '@/lib/markdown/resource.ts';
import { cn } from '@/lib/utils';
import { MarkdownBasePath } from './markdown-links.tsx';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './ui/dialog.tsx';

const notice =
  'inline-flex items-center gap-1.5 rounded-xl bg-muted px-3 py-2 text-sm text-muted-foreground [&_svg]:size-4';

/**
 * Where the picture is loaded from: a web picture or a data-URL image as it is, a workspace path (resolved next to the
 * Markdown's own file, if any) from the host; undefined for anything else, which is not shown.
 */
export function imageSource(src: string, basePath?: string): string | undefined {
  if (/^(?:https:\/\/|data:image\/(?:png|jpeg|webp|gif);base64,)/i.test(src)) return src;
  const path = workspaceReference(src, basePath);
  return path ? workFileUrl(path) : undefined;
}

/**
 * An image in a reply: shown at most 480px tall, full size in a dialog on click. A picture that is a message of its own
 * (reply-media.tsx) gives its frame's size and corners (`className`) and the picture's fit (`imageClassName`).
 */
export function MarkdownImage({
  src: given = '',
  alt = '',
  className,
  imageClassName,
}: {
  src?: string | undefined;
  alt?: string | undefined;
  className?: string | undefined;
  imageClassName?: string | undefined;
}) {
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  /** A web picture's path on the host, once asked for. */
  const [fetched, setFetched] = useState<{ from: string; path?: string }>();
  const source = imageSource(given, useContext(MarkdownBasePath));
  const web = source !== undefined && /^https:/i.test(source);
  const asked = web && fetched?.from === source ? fetched : undefined;
  const src = web ? asked?.path : source;
  if (web && !src && !failed) {
    const show = () => {
      setFetched({ from: source });
      webPicturePath(source).then(
        path => setFetched({ from: source, path }),
        () => setFailed(true),
      );
    };
    return (
      <button
        type="button"
        className={cn(notice, 'cursor-pointer hover:bg-secondary')}
        disabled={asked !== undefined}
        onClick={show}
        title={source}
      >
        <ImageIcon aria-hidden />
        {asked ? t('Loading picture…') : t('Show picture from {host}', { host: URL.parse(source)?.host ?? source })}
      </button>
    );
  }
  if (!src || failed)
    return (
      <span className={notice} role="img" aria-label={alt || t('Image')}>
        <ImageOff aria-hidden />
        {t('Image cannot be displayed')}
      </span>
    );
  return (
    <>
      <button
        type="button"
        className={cn('inline-block max-w-full cursor-zoom-in overflow-hidden rounded-xl', className)}
        onClick={() => setOpen(true)}
        aria-label={alt ? t('View image: {alt}', { alt }) : t('View image')}
      >
        <img
          className={cn('block max-h-120 max-w-full', imageClassName)}
          src={src}
          alt={alt}
          loading="lazy"
          onError={() => setFailed(true)}
        />
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="w-auto max-w-[94vw] sm:max-w-[94vw]">
          <DialogTitle className="sr-only">{alt || t('Image')}</DialogTitle>
          <DialogDescription className="sr-only">{src}</DialogDescription>
          <img className="m-auto max-h-[80vh] max-w-[90vw]" src={src} alt={alt} />
        </DialogContent>
      </Dialog>
    </>
  );
}
