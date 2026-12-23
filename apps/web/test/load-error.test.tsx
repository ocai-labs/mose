import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LoadError } from '@/components/load-error.tsx';
import { NotConnected } from '@/components/not-connected.tsx';

describe('the shared "Couldn\'t load this"', () => {
  it('says it could not load, gives the reason and offers Retry', () => {
    const html = renderToStaticMarkup(<LoadError reason="The host did not answer" onRetry={() => {}} />);
    expect(html).toContain('role="alert"');
    expect(html).toContain('Couldn&#x27;t load this');
    expect(html).toContain('The host did not answer');
    expect(html).toContain('Retry');
  });
  it('leaves the reason out when there is none', () => {
    const html = renderToStaticMarkup(<LoadError onRetry={() => {}} />);
    expect(html).toContain('Retry');
    expect(html.match(/<p[\s>]/g)).toHaveLength(1);
  });
});

describe('the shared "Not connected yet"', () => {
  it('is an empty state, not an alert, with nothing to retry', () => {
    const html = renderToStaticMarkup(<NotConnected />);
    expect(html).toContain('Not connected yet');
    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain('<button');
  });
});
