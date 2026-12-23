import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { failureText, isConflict, SaveConflict } from '@/components/artifact-preview.tsx';
import { deckPictureSource } from '@/components/deck-preview.tsx';
import { UnavailableError } from '@/lib/connection/domain.ts';
import { HostError } from '@/lib/connection/transport.ts';

describe('saving an edited page or deck', () => {
  it('says "Not connected yet" for a host without asset.save, and the reason otherwise', () => {
    expect(failureText(new UnavailableError('preview', 'asset.save is not built'), 'Save failed')).toBe(
      'Not connected yet',
    );
    expect(failureText(new HostError('too_large', 'The file is too large.'), 'Save failed')).toBe(
      'The file is too large.',
    );
    expect(failureText(new Error(''), 'Save failed')).toBe('Save failed');
    expect(failureText('nope', 'Save failed')).toBe('Save failed');
  });

  it('tells a version conflict apart and offers the user their text and the latest version', () => {
    expect(isConflict(new HostError('conflict', 'The file changed.'))).toBe(true);
    expect(isConflict(new HostError('internal', 'Broken.'))).toBe(false);
    expect(isConflict(new UnavailableError('preview', 'x'))).toBe(false);
    const html = renderToStaticMarkup(<SaveConflict text="Sunday brunch" busy={false} onReload={() => {}} />);
    expect(html).toContain('role="alert"');
    expect(html).toContain('Sunday brunch');
    expect(html).toContain('Copy your text');
    expect(html).toContain('Reload the latest version');
  });
});

describe('a deck page picture', () => {
  it('is a web picture or a workspace file next to the deck, never a file outside /work', () => {
    const deck = '/work/files/q3/review.deck.json';
    expect(deckPictureSource('chart.png', deck)).toBe('/work/files/q3/chart.png');
    expect(deckPictureSource('../shared/logo.png', deck)).toBe('/work/files/shared/logo.png');
    expect(deckPictureSource('https://example.com/a.png', deck)).toBe('https://example.com/a.png');
    for (const reference of [
      '/etc/passwd',
      '../../../../etc/passwd',
      '%2e%2e/%2e%2e/%2e%2e/%2e%2e/etc/passwd',
      'http://example.com/a.png',
      'file:///etc/passwd',
      'a\b.png',
    ])
      expect(deckPictureSource(reference, deck)).toBeUndefined();
  });
});
