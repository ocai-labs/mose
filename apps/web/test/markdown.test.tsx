import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { imageSource } from '@/components/markdown-media.tsx';
import { MessageMarkdown, normalizeMathDelimiters } from '@/components/message-markdown.tsx';

describe('math delimiters', () => {
  it('rewrites the LaTeX forms to dollars outside code', () => {
    expect(normalizeMathDelimiters('Area \\(a^2\\) and \\[x+y\\]')).toBe('Area $a^2$ and $$x+y$$');
    expect(normalizeMathDelimiters('`\\(code\\)` stays')).toBe('`\\(code\\)` stays');
    expect(normalizeMathDelimiters('```\n\\[x\\]\n```')).toBe('```\n\\[x\\]\n```');
  });

  it('reads a dollar before a digit as a price', () => {
    expect(normalizeMathDelimiters('**$34.99** or **$44.99**')).toBe('**\\$34.99** or **\\$44.99**');
    expect(normalizeMathDelimiters('$x$ costs \\$5')).toBe('$x$ costs \\$5');
  });

  it('makes a formula alone on its line a display formula', () => {
    expect(normalizeMathDelimiters('Sum:\n\n$$\\sum n$$\n')).toBe('Sum:\n\n$$\n\\sum n\n$$\n');
    expect(normalizeMathDelimiters('\\[x+y\\]')).toBe('$$\nx+y\n$$');
    expect(normalizeMathDelimiters('In a line, $$x$$ stays.')).toBe('In a line, $$x$$ stays.');
    expect(normalizeMathDelimiters('$$a$$ and $$b$$')).toBe('$$a$$ and $$b$$');
    expect(normalizeMathDelimiters('```\n$$x$$\n```')).toBe('```\n$$x$$\n```');
  });
});

describe('a reply in Markdown', () => {
  const html = (text: string) => renderToStaticMarkup(<MessageMarkdown text={text} />);

  it('draws emphasis, lists and tables', () => {
    const out = html('**Booked** for two\n\n- one\n- two\n\n| a | b |\n|---|---|\n| 1 | 2 |');
    expect(out).toContain('data-streamdown="strong"');
    expect(out).toContain('<li');
    expect(out).toContain('<table');
  });

  it('opens web links in a new tab and blocks other schemes', () => {
    const out = html('[OpenTable](https://www.opentable.com/r/1) and [bad](javascript:alert(1))');
    expect(out).toMatch(/href="https:\/\/www\.opentable\.com\/r\/1"[^>]*target="_blank"/);
    expect(out).not.toContain('javascript:');
  });

  it('keeps a single line break, and draws a formula alone on its line apart', () => {
    expect(html('> one\n> two')).toMatch(/one<br\/?>\s*two/);
    expect(html('$$x^2$$')).toContain('katex-display');
  });

  it('gives tables no buttons and code no line numbers', () => {
    expect(html('| a |\n|---|\n| 1 |')).not.toContain('<button');
    expect(html('```ts\nconst a = 1;\n```')).not.toContain('line-number');
  });

  it('shows a bare link on its own line as the whole URL', () => {
    expect(html('https://example.com/page')).toContain('https://example.com/page</a>');
  });

  it('shows a picture in the workspace from the host, and no picture from elsewhere', () => {
    const out = html('![fox](</work/images/fox in snow.png>)');
    expect(out).toContain('src="/api/work/file?path=%2Fwork%2Fimages%2Ffox%20in%20snow.png"');
    expect(html('![x](http://example.com/a.png) ![y](/etc/passwd.png)')).not.toContain('<img');
  });
});

describe('a Markdown picture', () => {
  it('loads web, data and workspace pictures, a relative one next to its document', () => {
    expect(imageSource('https://example.com/a.png')).toBe('https://example.com/a.png');
    expect(imageSource('data:image/png;base64,AAAA')).toBe('data:image/png;base64,AAAA');
    expect(imageSource('/work/images/fox.png')).toBe('/api/work/file?path=%2Fwork%2Fimages%2Ffox.png');
    expect(imageSource('chart.png', '/work/documents/a.md')).toBe(
      '/api/work/file?path=%2Fwork%2Fdocuments%2Fchart.png',
    );
    expect(imageSource('../../etc/a.png', '/work/documents/a.md')).toBeUndefined();
    expect(imageSource('javascript:alert(1)')).toBeUndefined();
  });
});
