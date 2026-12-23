import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import {
  containRect,
  editDeckText,
  isDeckFile,
  PAGE,
  pageBoxes,
  parseDeck,
  serializeDeck,
} from '@/lib/preview/deck.ts';
import { writeDeckPptx } from '@/lib/preview/deck-export.ts';

const png =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=';
const source = JSON.stringify({
  deck: 1,
  name: 'Quarterly review',
  accent: '#1A7F5A',
  owner: 'agent',
  pages: [
    { layout: 'cover', heading: 'Q3 review', subheading: 'October 2026' },
    {
      heading: 'Key points',
      points: ['Revenue up 12%', '30k new users'],
      picture: 'chart.png',
      caption: 'Monthly revenue',
      speakerNotes: 'Start with revenue',
      extra: true,
    },
    { layout: 'statement', heading: 'Keep the pace' },
  ],
});

describe('deck format', () => {
  it('recognises deck files by name', () => {
    expect(isDeckFile('work/review.deck.json')).toBe(true);
    expect(isDeckFile('work/review.json')).toBe(false);
  });

  it('reads pages, defaults the layout and keeps only known fields', () => {
    const deck = parseDeck(source);
    expect(deck).toMatchObject({ name: 'Quarterly review', accent: '#1a7f5a' });
    expect(deck.pages.map(page => page.layout)).toEqual(['cover', 'content', 'statement']);
    expect(deck.pages[1]).toEqual({
      layout: 'content',
      heading: 'Key points',
      points: ['Revenue up 12%', '30k new users'],
      picture: 'chart.png',
      caption: 'Monthly revenue',
      speakerNotes: 'Start with revenue',
    });
  });

  it('names the page and field when a deck is malformed', () => {
    expect(() => parseDeck('{"pages":[]}')).toThrow(/deck should be 1/);
    expect(() => parseDeck('{"deck":1,"pages":[{"layout":"cover"}]}')).toThrow('Missing heading on page 1');
    expect(() => parseDeck('{"deck":1,"pages":[{"heading":"a","layout":"grid"}]}')).toThrow(/layout on page 1/);
    expect(() => parseDeck('{"deck":1,"pages":[{"heading":"a","points":[1]}]}')).toThrow(/points on page 1/);
    expect(() => parseDeck('not json')).toThrow('not valid JSON');
  });

  it('saves edited text without dropping fields the viewer does not know', () => {
    let deck = parseDeck(source);
    deck = editDeckText(deck, 1, { field: 'points', index: 1 }, '32k new users');
    deck = editDeckText(deck, 0, { field: 'heading' }, 'Q3 recap');
    const saved = JSON.parse(serializeDeck(source, deck));
    expect(saved).toMatchObject({
      owner: 'agent',
      pages: [
        { heading: 'Q3 recap' },
        { points: ['Revenue up 12%', '32k new users'], extra: true },
        { heading: 'Keep the pace' },
      ],
    });
    expect(saved.pages[2]).not.toHaveProperty('layout', 'content');
  });
});

describe('deck geometry', () => {
  it('fits a picture whole and centred', () => {
    expect(containRect({ width: 200, height: 100 }, { x: 10, y: 10, width: 100, height: 100 })).toEqual({
      x: 10,
      y: 35,
      width: 100,
      height: 50,
    });
  });

  it('places points beside a picture and keeps every box on the page', () => {
    const boxes = pageBoxes(parseDeck(source).pages[1]!) as Record<
      string,
      { x: number; y: number; width: number; height: number }
    >;
    expect(boxes.points!.x + boxes.points!.width).toBeLessThan(boxes.picture!.x);
    for (const box of Object.values(boxes)) {
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(PAGE.width);
      expect(box.y + box.height).toBeLessThanOrEqual(PAGE.height);
    }
  });
});

describe('PPTX export', () => {
  it('writes editable text, bullets, the picture and speaker notes from the deck data', async () => {
    const blob = await writeDeckPptx(parseDeck(source), new Map([[1, { url: png, width: 1, height: 1 }]]));
    const zip = await JSZip.loadAsync(await blob.arrayBuffer());
    const slides = Object.keys(zip.files).filter(name => /^ppt\/slides\/slide\d+\.xml$/.test(name));
    expect(slides).toHaveLength(3);
    const second = await zip.file('ppt/slides/slide2.xml')!.async('string');
    expect(second).toContain('<a:t>Key points</a:t>');
    expect(second).toContain('<a:t>30k new users</a:t>');
    expect(second).toContain('<a:buChar');
    expect(second).toContain('<p:pic>');
    expect(await zip.file('ppt/slides/slide1.xml')!.async('string')).toContain('<a:t>Q3 review</a:t>');
    const notes = await Promise.all(
      Object.keys(zip.files)
        .filter(name => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(name))
        .map(name => zip.file(name)!.async('string')),
    );
    expect(notes.some(xml => xml.includes('Start with revenue'))).toBe(true);
    const presentation = await zip.file('ppt/presentation.xml')!.async('string');
    expect(presentation).toMatch(/<p:sldSz cx="12192000" cy="6858000"/);
  });
});
