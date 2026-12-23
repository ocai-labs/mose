import { ImageOff } from 'lucide-react';
import { type CSSProperties, type ReactNode, useEffect, useRef, useState } from 'react';
import { t } from '@/lib/i18n.ts';
import {
  COLORS,
  containRect,
  type Deck,
  type DeckPage,
  type DeckTextField,
  deckAccent,
  PAGE,
  pageBoxes,
  TYPE,
} from '@/lib/preview/deck.ts';
import type { DeckPicture } from '@/lib/preview/deck-export.ts';
import { cn } from '@/lib/utils';

type Box = { x: number; y: number; width: number; height: number };
const place = (box: Box, extra: CSSProperties = {}): CSSProperties => ({
  left: box.x,
  top: box.y,
  width: box.width,
  height: box.height,
  ...extra,
});
const pageColors = {
  '--deck-paper': COLORS.paper,
  '--deck-ink': COLORS.ink,
  '--deck-soft': COLORS.soft,
  '--deck-placeholder': COLORS.placeholder,
  '--deck-placeholder-icon': COLORS.placeholderIcon,
} as CSSProperties;

interface PageProps {
  deck: Deck;
  index: number;
  picture?: DeckPicture | 'missing' | undefined;
  editing?: boolean;
  onEdit?: ((target: DeckTextField, value: string) => void) | undefined;
}

/** A page at its true 1280 × 720 size, laid out from the same boxes the PPTX writer uses. */
export function DeckPageCanvas({ deck, index, picture, editing = false, onEdit }: PageProps) {
  const page: DeckPage = deck.pages[index]!;
  const accent = deckAccent(deck);
  const boxes = pageBoxes(page) as Partial<
    Record<'band' | 'rule' | 'heading' | 'subheading' | 'points' | 'picture' | 'caption', Box>
  >;
  const editable = (
    target: DeckTextField,
    value: string,
    className: string,
    style: CSSProperties,
    as: 'div' | 'li' = 'div',
  ): ReactNode => {
    const Tag = as;
    return (
      <Tag
        key={target.field === 'points' ? `point-${target.index}` : target.field}
        className={cn(
          className,
          editing &&
            'cursor-text rounded-sm outline-dashed outline-2 outline-ring outline-offset-4 focus:outline-primary focus:outline-solid',
        )}
        style={style}
        contentEditable={editing ? 'plaintext-only' : false}
        suppressContentEditableWarning
        role={editing ? 'textbox' : undefined}
        onBlur={event => {
          if (editing && event.currentTarget.innerText !== value) onEdit?.(target, event.currentTarget.innerText);
        }}
      >
        {value}
      </Tag>
    );
  };
  const shape = (box: Box | undefined) =>
    box && <div className="absolute" style={place(box, { background: accent })} />;
  return (
    <div
      className="relative overflow-hidden bg-(--deck-paper) font-sans text-(--deck-ink) [print-color-adjust:exact]"
      style={{ width: PAGE.width, height: PAGE.height, ...pageColors }}
    >
      {shape(boxes.band)}
      {shape(boxes.rule)}
      {page.layout === 'cover' && (
        <>
          <div className="absolute flex items-end" style={place(boxes.heading!)}>
            {editable({ field: 'heading' }, page.heading, 'line-clamp-3 w-full font-bold leading-tight', {
              fontSize: TYPE.cover,
            })}
          </div>
          {page.subheading !== undefined && (
            <div className="absolute" style={place(boxes.subheading!)}>
              {editable({ field: 'subheading' }, page.subheading, 'line-clamp-2 text-(--deck-soft) leading-snug', {
                fontSize: TYPE.coverSub,
              })}
            </div>
          )}
        </>
      )}
      {page.layout === 'statement' && (
        <>
          <div className="absolute flex items-center justify-center text-center" style={place(boxes.heading!)}>
            {editable({ field: 'heading' }, page.heading, 'line-clamp-4 w-full font-bold leading-snug', {
              fontSize: TYPE.statement,
            })}
          </div>
          {page.subheading !== undefined && (
            <div className="absolute text-center" style={place(boxes.subheading!)}>
              {editable({ field: 'subheading' }, page.subheading, 'line-clamp-2 text-(--deck-soft)', {
                fontSize: TYPE.statementSub,
              })}
            </div>
          )}
        </>
      )}
      {page.layout === 'content' && (
        <>
          <div className="absolute flex items-end" style={place(boxes.heading!)}>
            {editable({ field: 'heading' }, page.heading, 'line-clamp-2 w-full font-bold leading-tight', {
              fontSize: TYPE.heading,
            })}
          </div>
          {boxes.points && (
            <ul
              className="absolute grid list-disc content-start gap-3 overflow-hidden pl-9 leading-snug marker:text-(--deck-accent)"
              style={place(boxes.points, { fontSize: TYPE.point, ['--deck-accent' as string]: accent })}
            >
              {page.points!.map((point, at) => editable({ field: 'points', index: at }, point, '', {}, 'li'))}
            </ul>
          )}
          {boxes.picture && (
            <div className="absolute" style={place(boxes.picture)}>
              {picture && picture !== 'missing' ? (
                <img
                  className="absolute"
                  style={place(
                    containRect(picture, { x: 0, y: 0, width: boxes.picture.width, height: boxes.picture.height }),
                  )}
                  src={picture.url}
                  alt={page.caption ?? page.heading}
                />
              ) : (
                <div className="grid size-full place-items-center rounded-2xl bg-(--deck-placeholder) text-(--deck-placeholder-icon)">
                  {picture === 'missing' && (
                    <ImageOff className="size-16" aria-label={t('The image could not be loaded')} />
                  )}
                </div>
              )}
            </div>
          )}
          {boxes.caption && (
            <div className="absolute text-center" style={place(boxes.caption)}>
              {editable({ field: 'caption' }, page.caption ?? '', 'truncate text-(--deck-soft)', {
                fontSize: TYPE.caption,
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** Fits a page canvas to its container's width by scaling, never by re-laying out, so every size shows the same page. */
export function ScaledDeckPage({ className, ...props }: PageProps & { className?: string }) {
  const frame = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(0);
  useEffect(() => {
    const element = frame.current;
    if (!element) return;
    const measure = () => setScale(element.clientWidth / PAGE.width);
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    return () => observer.disconnect();
  }, []);
  return (
    <div
      ref={frame}
      className={cn('relative aspect-video w-full overflow-hidden bg-(--deck-paper)', className)}
      style={pageColors}
    >
      {scale > 0 && (
        <div className="absolute top-0 left-0 origin-top-left" style={{ transform: `scale(${scale})` }}>
          <DeckPageCanvas {...props} />
        </div>
      )}
    </div>
  );
}
