/**
 * Decks: a presentation the agent writes as structured data in a `*.deck.json` workspace file. The page renders it,
 * edits its text, and exports it as an editable PPTX or, through the browser's print dialog, as a PDF. Decks hold no
 * HTML.
 *
 * {
 *   "deck": 1,
 *   "name": "Q3 review",
 *   "accent": "#2f6fde",
 *   "pages": [
 *     { "layout": "cover", "heading": "Q3 review", "subheading": "October 2026" },
 *     { "layout": "content", "heading": "Key points", "points": ["…"], "picture": "chart.png", "caption": "…", "speakerNotes": "…" },
 *     { "layout": "statement", "heading": "The conclusion in one line", "subheading": "Supporting note" }
 *   ]
 * }
 */
import { t } from '@/lib/i18n.ts';

export const DECK_VERSION = 1;
export const DECK_LAYOUTS = ['cover', 'content', 'statement'] as const;
export type DeckLayout = (typeof DECK_LAYOUTS)[number];
export interface DeckPage {
  layout: DeckLayout;
  heading: string;
  subheading?: string;
  points?: string[];
  /** A workspace image path (relative to the deck file) or an https URL. */
  picture?: string;
  caption?: string;
  speakerNotes?: string;
}
export interface Deck {
  deck: typeof DECK_VERSION;
  name: string;
  accent?: string;
  pages: DeckPage[];
}

export const MAX_DECK_PAGES = 120;
const MAX_POINTS = 12;
const DEFAULT_ACCENT = '#2f6fde';

/** Pages are drawn on a 1280 × 720 CSS-pixel canvas: 13.333 × 7.5 in at 96 px per inch, PowerPoint's widescreen size. */
export const PAGE = { width: 1280, height: 720 } as const;

export const isDeckFile = (name: string) => /\.deck\.json$/i.test(name);

function text(value: unknown, field: string, limit: number, required = false): string | undefined {
  if (value === undefined || value === null) {
    if (required) throw new Error(t('Missing {field}', { field }));
    return undefined;
  }
  if (typeof value !== 'string') throw new Error(t('{field} must be text', { field }));
  return value.slice(0, limit);
}

/** Read and check a deck file. Errors name the page and field so the agent (or user) can fix the file. */
export function parseDeck(source: string): Deck {
  let data: unknown;
  try {
    data = JSON.parse(source);
  } catch {
    throw new Error(t('The deck file is not valid JSON'));
  }
  if (!data || typeof data !== 'object' || Array.isArray(data))
    throw new Error(t('The deck file should be a JSON object'));
  const root = data as Record<string, unknown>;
  if (root.deck !== DECK_VERSION)
    throw new Error(t('Unsupported deck version: deck should be {version}', { version: DECK_VERSION }));
  if (!Array.isArray(root.pages) || !root.pages.length) throw new Error(t('The deck has no pages'));
  if (root.pages.length > MAX_DECK_PAGES)
    throw new Error(t('The deck has more than {max} pages; split it', { max: MAX_DECK_PAGES }));
  const accent =
    typeof root.accent === 'string' && /^#[0-9a-f]{6}$/i.test(root.accent) ? root.accent.toLowerCase() : undefined;
  const pages = root.pages.map((value: unknown, index): DeckPage => {
    const number = index + 1,
      where = (field: string) => t('{field} on page {number}', { field, number });
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error(t('Page {number} has an invalid format', { number }));
    const page = value as Record<string, unknown>;
    const layout = page.layout ?? 'content';
    if (!DECK_LAYOUTS.includes(layout as DeckLayout))
      throw new Error(
        t('layout on page {number} must be one of {layouts}', { number, layouts: DECK_LAYOUTS.join(', ') }),
      );
    if (
      page.points !== undefined &&
      (!Array.isArray(page.points) || page.points.some(point => typeof point !== 'string'))
    )
      throw new Error(t('points on page {number} must be a list of text', { number }));
    const points = (page.points as string[] | undefined)?.slice(0, MAX_POINTS).map(point => point.slice(0, 400));
    const fields = {
      subheading: text(page.subheading, where('subheading'), 300),
      picture: text(page.picture, where('picture'), 2048),
      caption: text(page.caption, where('caption'), 300),
      speakerNotes: text(page.speakerNotes, where('speakerNotes'), 8000),
    };
    return {
      layout: layout as DeckLayout,
      heading: text(page.heading, where('heading'), 300, true)!,
      ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value)),
      ...(points?.length ? { points } : {}),
    };
  });
  return {
    deck: DECK_VERSION,
    name: text(root.name, 'name', 200)?.trim() || t('Presentation'),
    ...(accent ? { accent } : {}),
    pages,
  };
}

export const deckAccent = (deck: Deck) => deck.accent ?? DEFAULT_ACCENT;

/** Every text field of a page that the viewer lets the user edit in place. */
export type DeckTextField = { field: 'heading' | 'subheading' | 'caption' } | { field: 'points'; index: number };

export function editDeckText(deck: Deck, pageIndex: number, target: DeckTextField, value: string): Deck {
  const pages = deck.pages.map((page, index) => {
    if (index !== pageIndex) return page;
    if (target.field !== 'points') return { ...page, [target.field]: value };
    return { ...page, points: (page.points ?? []).map((point, at) => (at === target.index ? value : point)) };
  });
  return { ...deck, pages };
}

/** Saving keeps the agent's own key order and any fields this viewer does not know, changing only edited text. */
export function serializeDeck(source: string, deck: Deck): string {
  const original = JSON.parse(source) as Record<string, unknown> & { pages: Record<string, unknown>[] };
  original.pages = original.pages.map((page, index) => {
    const edited = deck.pages[index]!;
    const next: Record<string, unknown> = { ...page, heading: edited.heading };
    for (const field of ['subheading', 'caption'] as const)
      if (edited[field] !== undefined) next[field] = edited[field];
    if (edited.points) next.points = edited.points;
    return next;
  });
  return JSON.stringify(original, null, 2);
}

/** Where a picture of the given size sits inside a box when it is scaled to fit whole, centred. */
export function containRect(
  image: { width: number; height: number },
  box: { x: number; y: number; width: number; height: number },
) {
  if (image.width <= 0 || image.height <= 0) return box;
  const scale = Math.min(box.width / image.width, box.height / image.height);
  const width = image.width * scale,
    height = image.height * scale;
  return { x: box.x + (box.width - width) / 2, y: box.y + (box.height - height) / 2, width, height };
}

/**
 * One geometry for the screen, print and PPTX: the boxes each layout places its text and picture in, in page pixels.
 * The renderer and the PPTX writer both read these, so an exported slide keeps the preview's arrangement.
 */
export function pageBoxes(page: DeckPage) {
  const margin = 88,
    top = 72,
    bottom = 64,
    width = PAGE.width - margin * 2;
  if (page.layout === 'cover')
    return {
      band: { x: 0, y: 0, width: 20, height: PAGE.height },
      heading: { x: margin, y: 236, width, height: 176 },
      subheading: { x: margin, y: 428, width, height: 96 },
    };
  if (page.layout === 'statement')
    return {
      rule: { x: PAGE.width / 2 - 40, y: 176, width: 80, height: 6 },
      heading: { x: margin + 40, y: 216, width: width - 80, height: 228 },
      subheading: { x: margin + 40, y: 468, width: width - 80, height: 80 },
    };
  const body = { y: 196, height: PAGE.height - 196 - bottom };
  const captioned = page.picture && page.caption ? 40 : 0;
  const split = Boolean(page.points?.length && page.picture);
  const columnGap = 48,
    textWidth = split ? Math.round((width - columnGap) * 0.52) : width;
  const pictureX = split ? margin + textWidth + columnGap : margin,
    pictureWidth = split ? width - textWidth - columnGap : width;
  return {
    heading: { x: margin, y: top, width, height: 88 },
    rule: { x: margin, y: 168, width: 72, height: 5 },
    ...(page.points?.length ? { points: { x: margin, y: body.y, width: textWidth, height: body.height } } : {}),
    ...(page.picture
      ? { picture: { x: pictureX, y: body.y, width: pictureWidth, height: body.height - captioned } }
      : {}),
    ...(captioned
      ? {
          caption: { x: pictureX, y: body.y + body.height - captioned + 8, width: pictureWidth, height: captioned - 8 },
        }
      : {}),
  };
}

/** Type sizes in page pixels; the PPTX writer converts them to points. */
export const TYPE = {
  cover: 64,
  coverSub: 30,
  heading: 44,
  point: 28,
  caption: 20,
  statement: 52,
  statementSub: 26,
} as const;

/** Page colors, shared with the PPTX writer (which only takes hex). Pages are printable documents, so they never follow the dark theme. */
export const COLORS = {
  paper: '#ffffff',
  ink: '#1f2328',
  soft: '#5b6270',
  placeholder: '#f1f3f5',
  placeholderIcon: '#8a919c',
} as const;
