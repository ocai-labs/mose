// The messages of a reply that are not words: pictures, a
// recording, a video and a workspace file, each a message of its own in the reply's group (reply-media.ts splits them
// out), 4px from the next, with the group's corners.
import { CodeXml, FileText, Presentation } from 'lucide-react';
import { imageSource, MarkdownImage } from '@/components/markdown-media.tsx';
import { Message, MessageContent } from '@/components/ui/message';
import { WorkspaceFileButton } from '@/components/workspace-file.tsx';
import { attachmentLabel, type FileKind, fileKind } from '@/lib/chat/attachments.ts';
import type { ReplyMedia } from '@/lib/chat/reply-media.ts';
import { t } from '@/lib/i18n.ts';
import { isDeckFile } from '@/lib/preview/deck.ts';
import { cn } from '@/lib/utils';

/**
 * The corners of message `index` of a reply's `count`: 22px, but 6px where it touches another message of
 * the group (its top left under one, its bottom left over one).
 */
export function groupCorners(index: number, count: number): string {
  return cn('rounded-[22px]', index > 0 && 'rounded-tl-[6px]', index < count - 1 && 'rounded-bl-[6px]');
}

/** Where the group puts a message: in the group's position, `appear`: fading in (a reply that just finished). */
interface Placed {
  index: number;
  count: number;
  appear: boolean;
}

const fade = 'fade-in animate-in duration-200 motion-reduce:animate-none';

/**
 * Pictures on lines next to each other, one message: one at its own shape, at most 280px wide and 320px tall; several
 * side by side as 171px squares, 4px apart, the corners where two touch 6px too. A click shows one whole.
 */
export function ReplyImages({ images, index, count, appear }: { images: ReplyMedia[] } & Placed) {
  const single = images.length === 1;
  const last = images.length - 1;
  return (
    <Message className={cn(appear && fade)} data-slot="reply-images">
      <MessageContent className="flex max-w-[85%] flex-row flex-wrap gap-1">
        {images.map((image, position) => (
          <MarkdownImage
            // biome-ignore lint/suspicious/noArrayIndexKey: a row of pictures only grows at its end
            key={position}
            src={image.src}
            alt={image.alt}
            className={cn(
              'block bg-muted',
              'rounded-[22px]',
              (index > 0 || position > 0) && 'rounded-tl-[6px]',
              (index < count - 1 || position > 0) && 'rounded-bl-[6px]',
              position < last && 'rounded-r-[6px]',
              single ? 'max-w-[280px]' : 'size-[171px]',
            )}
            imageClassName={single ? 'max-h-80' : 'size-full max-h-none object-cover'}
          />
        ))}
      </MessageContent>
    </Message>
  );
}

/** A recording: a 280px pill on the reply's color, the browser's own controls in it. */
export function ReplyAudio({ media, appear }: { media: ReplyMedia } & Placed) {
  const src = imageSource(media.src);
  return (
    <Message className={cn(appear && fade)} data-slot="reply-audio">
      <MessageContent>
        <div className="flex w-[280px] max-w-full items-center rounded-full bg-secondary px-3 py-2.5">
          {src ? (
            // biome-ignore lint/a11y/useMediaCaption: a recording from the agent has no caption track to attach
            <audio className="h-8 w-full" src={src} controls preload="metadata" aria-label={media.alt || t('Audio')} />
          ) : (
            <span className="text-muted-foreground text-sm">{t('The file could not be shown')}</span>
          )}
        </div>
      </MessageContent>
    </Message>
  );
}

/** A video: 280px wide at its own shape, with the group's corners and the browser's own controls. */
export function ReplyVideo({ media, index, count, appear }: { media: ReplyMedia } & Placed) {
  const src = imageSource(media.src);
  return (
    <Message className={cn(appear && fade)} data-slot="reply-video">
      <MessageContent>
        {src ? (
          // biome-ignore lint/a11y/useMediaCaption: a video from the agent has no caption track to attach
          <video
            className={cn('block w-[280px] max-w-full bg-muted', groupCorners(index, count))}
            src={src}
            controls
            preload="metadata"
            aria-label={media.alt || t('Video')}
          />
        ) : (
          <span className="text-muted-foreground text-sm">{t('The file could not be shown')}</span>
        )}
      </MessageContent>
    </Message>
  );
}

/** The kinds shown with a code icon (plain text and data), as on a sent file's card. */
const CODE_KINDS = new Set<FileKind>(['txt', 'md', 'csv', 'tsv', 'json', 'text']);

/**
 * A workspace file the reply gives, as the card of a file the user sent (file-chip.tsx): 280 × 60, a blue-tinted icon
 * square, the name and its kind under it, with the group's corners. A click opens the file.
 */
export function ReplyFile({ path, label, index, count, appear }: { path: string; label: string } & Placed) {
  const name = path.split('/').pop() || path;
  const kind = fileKind(name) ?? 'file';
  const Icon = isDeckFile(name) ? Presentation : CODE_KINDS.has(kind) ? CodeXml : FileText;
  return (
    <Message className={cn(appear && fade)} data-slot="reply-file">
      <MessageContent>
        <WorkspaceFileButton
          path={path}
          label={label}
          className={cn(
            'flex h-15 w-70 max-w-full cursor-pointer items-center gap-2 bg-secondary py-2.5 ps-3 pe-4 text-left hover:bg-muted',
            groupCorners(index, count),
          )}
        >
          <span className="grid size-10 shrink-0 place-items-center rounded-[10px] bg-primary/10 text-primary">
            <Icon className="size-3.75" aria-hidden />
          </span>
          <span className="flex min-w-0 flex-col">
            <span className="truncate font-medium text-subheadline">{label}</span>
            <span className="text-footnote text-foreground/53">{attachmentLabel(name, kind)}</span>
          </span>
        </WorkspaceFileButton>
      </MessageContent>
    </Message>
  );
}
