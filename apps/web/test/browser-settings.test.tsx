import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { BrowserCard } from '@/components/settings/browser.tsx';
import { addressProblem, searchEngines } from '@/lib/browser-settings.ts';

describe('browser settings', () => {
  it('checks a typed address the way the host does', () => {
    expect(addressProblem('https://kagi.com/search?q=%s', true)).toBeUndefined();
    expect(addressProblem('https://kagi.com/search?q=', true)).toBe('Put %s where the search words go.');
    expect(addressProblem('javascript:alert(%s)', true)).toBe('The address must start with http:// or https://.');
    expect(addressProblem('kagi.com/search?q=%s', true)).toBe('That is not a web address. It starts with https://.');
    expect(addressProblem('  ', false)).toBe('Enter a web address.');
    expect(addressProblem('https://example.com', false)).toBeUndefined();
    expect(addressProblem('chrome://settings', false)).toBe('The address must start with http:// or https://.');
  });

  it('offers DuckDuckGo first, then Google, Bing and Custom', () => {
    expect(searchEngines().map(engine => engine.value)).toEqual(['duckduckgo', 'google', 'bing', 'custom']);
  });

  it('shows the custom address, the home page and a pending restart on the rows', () => {
    const html = renderToStaticMarkup(
      <BrowserCard
        browser={{
          search: 'custom',
          searchUrl: 'https://kagi.com/search?q=%s',
          homePage: 'https://example.com/',
          pending: true,
        }}
        offline={false}
        send={vi.fn()}
        save={vi.fn()}
      />,
    );
    expect(html).toContain('Search engine');
    expect(html).toContain('https://kagi.com/search?q=%s · Applies when the agent is idle');
    expect(html).toContain('https://example.com/ · Applies when the agent is idle');
    expect(html.match(/Change/g)).toHaveLength(2);
  });

  it('shows no note and no Change button for the defaults', () => {
    const html = renderToStaticMarkup(
      <BrowserCard browser={{ search: 'duckduckgo' }} offline={false} send={vi.fn()} save={vi.fn()} />,
    );
    expect(html).not.toContain('Applies when the agent is idle');
    expect(html).not.toContain('Change');
  });
});
