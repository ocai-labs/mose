import { t } from '@/lib/i18n.ts';
import { COLORS, containRect, type Deck, type DeckPage, deckAccent, PAGE, pageBoxes, TYPE } from './deck.ts';

/** A deck picture after loading: inlined bytes plus its natural size, so both the preview and the PPTX can fit it. */
export interface DeckPicture {
  url: string;
  width: number;
  height: number;
}

const INCH = 96;
const inches = (box: { x: number; y: number; width: number; height: number }) => ({
  x: box.x / INCH,
  y: box.y / INCH,
  w: box.width / INCH,
  h: box.height / INCH,
});
const points = (px: number) => Math.round(px * 0.75 * 10) / 10;
const FONT = 'Microsoft YaHei';
const pptxColor = (hex: string) => hex.slice(1).toUpperCase();
const INK = pptxColor(COLORS.ink),
  SOFT = pptxColor(COLORS.soft);

type Box = { x: number; y: number; width: number; height: number };
type Boxes = Partial<Record<'band' | 'rule' | 'heading' | 'subheading' | 'points' | 'picture' | 'caption', Box>>;
type Slide = ReturnType<InstanceType<typeof import('pptxgenjs').default>['addSlide']>;

const common = { fontFace: FONT, margin: 0, valign: 'top' as const, fit: 'shrink' as const };

/** A cover: the heading at the bottom of its box, the subheading under it. */
function coverSlide(slide: Slide, page: DeckPage, boxes: Boxes) {
  slide.addText(page.heading, {
    ...inches(boxes.heading!),
    ...common,
    valign: 'bottom',
    fontSize: points(TYPE.cover),
    bold: true,
    color: INK,
  });
  if (page.subheading)
    slide.addText(page.subheading, {
      ...inches(boxes.subheading!),
      ...common,
      fontSize: points(TYPE.coverSub),
      color: SOFT,
    });
}

/** A statement: one centred line and a note under it. */
function statementSlide(slide: Slide, page: DeckPage, boxes: Boxes) {
  slide.addText(page.heading, {
    ...inches(boxes.heading!),
    ...common,
    align: 'center',
    valign: 'middle',
    fontSize: points(TYPE.statement),
    bold: true,
    color: INK,
  });
  if (page.subheading)
    slide.addText(page.subheading, {
      ...inches(boxes.subheading!),
      ...common,
      align: 'center',
      fontSize: points(TYPE.statementSub),
      color: SOFT,
    });
}

/** A content page: the heading, bulleted points, the picture fitted whole, its caption. */
function contentSlide(slide: Slide, page: DeckPage, boxes: Boxes, picture: DeckPicture | undefined) {
  slide.addText(page.heading, {
    ...inches(boxes.heading!),
    ...common,
    valign: 'bottom',
    fontSize: points(TYPE.heading),
    bold: true,
    color: INK,
  });
  if (boxes.points && page.points?.length)
    slide.addText(
      page.points.map(text => ({ text, options: { bullet: { indent: 22 }, breakLine: true, paraSpaceAfter: 12 } })),
      { ...inches(boxes.points), ...common, fontSize: points(TYPE.point), color: INK },
    );
  if (boxes.picture && picture) slide.addImage({ data: picture.url, ...inches(containRect(picture, boxes.picture)) });
  if (boxes.caption && page.caption)
    slide.addText(page.caption, {
      ...inches(boxes.caption),
      ...common,
      align: 'center',
      fontSize: points(TYPE.caption),
      color: SOFT,
    });
}

/**
 * PowerPoint from the deck data itself: every heading, point and caption is a real text box the user can edit, the
 * accent shapes are native shapes, and speaker notes become slide notes. Pictures that failed to load are left out.
 */
export async function writeDeckPptx(deck: Deck, pictures: ReadonlyMap<number, DeckPicture>): Promise<Blob> {
  const { default: PptxGenJS } = await import('pptxgenjs');
  const pptx = new PptxGenJS();
  pptx.defineLayout({ name: 'DECK', width: PAGE.width / INCH, height: PAGE.height / INCH });
  pptx.layout = 'DECK';
  pptx.title = deck.name;
  pptx.author = 'Mose';
  const accent = pptxColor(deckAccent(deck));
  deck.pages.forEach((page, index) => {
    const slide = pptx.addSlide();
    slide.background = { color: pptxColor(COLORS.paper) };
    const boxes = pageBoxes(page) as Boxes;
    for (const shape of [boxes.band, boxes.rule])
      if (shape)
        slide.addShape(pptx.ShapeType.rect, { ...inches(shape), fill: { color: accent }, line: { type: 'none' } });
    if (page.layout === 'cover') coverSlide(slide, page, boxes);
    else if (page.layout === 'statement') statementSlide(slide, page, boxes);
    else contentSlide(slide, page, boxes, pictures.get(index));
    if (page.speakerNotes) slide.addNotes(page.speakerNotes);
  });
  const result = await pptx.write({ outputType: 'blob', compression: true });
  if (!(result instanceof Blob)) throw new Error(t('Cannot create the PPTX file'));
  return result;
}
