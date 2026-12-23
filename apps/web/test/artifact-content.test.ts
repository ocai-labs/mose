import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { WorkspaceAsset } from '@mose/protocol';
import { describe, expect, it } from 'vitest';
import {
  ArtifactResources,
  artifactFloor,
  artifactResource,
  editArtifactText,
  parseArtifact,
  transformMarkup,
} from '@/lib/preview/artifact-content.ts';

const asset = (path: string, mime: string, text: string): WorkspaceAsset => ({
  path,
  name: path.split('/').pop()!,
  mime,
  size: text.length,
  data: Buffer.from(text).toString('base64'),
  kind: 'text',
});

describe('parking styles while the page is parsed', () => {
  it('parks an HTML <style> as a template and brings its CSS back unchanged', () => {
    const parked = transformMarkup(
      '<style>a > b { color: red }</style><p style="color:red" onclick="x()">Hi</p>',
      false,
    );
    expect(parked).toContain('<template data-pa-inert-stylesheet="">');
    expect(parked).not.toContain('<style');
    expect(parked).not.toContain('style="color:red"');
    const restored = transformMarkup(parked, true);
    expect(restored).toContain('<style>a > b { color: red }</style>');
    expect(restored).toContain('style="color:red"');
    expect(restored).toContain('onclick="x()"');
  });

  it('parks an SVG <style> without losing its CSS, and restores it', () => {
    const source =
      '<svg viewBox="0 0 10 10"><style>.dot > circle { fill: red }</style><circle class="dot" r="4"/></svg>';
    const parked = transformMarkup(source, false);
    expect(parked).toContain('<desc data-pa-inert-stylesheet="">.dot &gt; circle { fill: red }</desc>');
    const restored = transformMarkup(parked, true);
    expect(restored).toContain('<svg viewBox="0 0 10 10"><style>.dot &gt; circle { fill: red }</style>');
    // The browser reads the escaped text back as the same CSS.
    expect(transformMarkup(restored, false)).toBe(parked);
  });

  it('leaves a <template> inside SVG alone instead of failing', () => {
    const source = '<svg><template><circle r="1"/></template></svg>';
    expect(() => transformMarkup(source, false)).not.toThrow();
    expect(() => transformMarkup(transformMarkup(source, false), true)).not.toThrow();
  });

  it('drops markers a file writes itself, so it cannot pose as a parked stylesheet', () => {
    const parked = transformMarkup('<template data-pa-inert-stylesheet>p{}</template>', false);
    expect(parked).not.toContain('data-pa-inert-stylesheet');
    expect(transformMarkup(parked, true)).not.toContain('<style');
  });
});

describe('an HTML page and its text edits', () => {
  const source = [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<!-- kept as written -->',
    '<head><title>  Weekend\n plan </title><style>p > b { color: red }</style></head>',
    '<body>',
    '  <h1 class="big">Saturday</h1>',
    '  <p>Dinner at <b>Kru</b> &amp; drinks</p>',
    '  <svg><text>Chart label</text></svg>',
    '  <div data-artifact-text="0">Sunday</div>',
    '</body>',
    '</html>',
  ].join('\r\n');

  it('lists the visible text, skipping styles and SVG, and drops markers written in the file', () => {
    const parsed = parseArtifact(source, 'weekend.html');
    expect(parsed.title).toBe('Weekend plan');
    expect(parsed.page.texts).toEqual(['Saturday', 'Dinner at ', 'Kru', ' & drinks', 'Sunday']);
    expect(parsed.page.html.match(/data-artifact-text=/g)).toHaveLength(5);
    expect(parsed.page.html).toContain('<div><span data-artifact-text="4">Sunday</span></div>');
  });

  it('writes only the edited characters back: doctype, comments and line breaks stay as they were', () => {
    const parsed = parseArtifact(source, 'weekend.html');
    const edited = editArtifactText(parsed, { 0: 'Sunday <brunch>', 3: ' & dessert' });
    expect(edited).toBe(
      source.replace('>Saturday<', '>Sunday &lt;brunch&gt;<').replace('</b> &amp; drinks', '</b> &amp; dessert'),
    );
    expect(edited.startsWith('<!DOCTYPE html>\r\n<html lang="en">\r\n<!-- kept as written -->')).toBe(true);
    expect(parseArtifact(edited, 'weekend.html').page.texts[0]).toBe('Sunday <brunch>');
  });

  it('writes the whole page again, doctype kept, when a text is not a plain run in the source', () => {
    const page = '<!DOCTYPE html><html><body><p>1 < 2</p></body></html>';
    const edited = editArtifactText(parseArtifact(page, 'a.html'), { 0: '3 < 4' });
    expect(edited).toBe('<!DOCTYPE html><html><head></head><body><p>3 &lt; 4</p></body></html>');
  });
});

describe('what a page may read', () => {
  const page = '/work/files/site/index.html';

  it('keeps local files inside the page folder and the workspace', () => {
    expect(artifactFloor(page)).toBe('/work/files/site/');
    expect(artifactFloor('/etc/page.html')).toBe('/work/');
    expect(artifactResource('./css/site.css', page)).toBe('/work/files/site/css/site.css');
    expect(artifactResource('img/a%20b.png', page)).toBe('/work/files/site/img/a b.png');
    for (const value of [
      '/work/memory/notes.md',
      '../../memory/notes.md',
      '../site2/a.css',
      '%2e%2e/%2e%2e/memory/notes.md',
      '..%2f..%2fmemory%2fnotes.md',
      '/etc/passwd',
      'css\\..\\..\\x.css',
      'file:///etc/passwd',
    ])
      expect(artifactResource(value, page)).toBeNull();
    // A stylesheet in a subfolder resolves next to itself, still within the page's folder.
    expect(artifactResource('../fonts/a.woff2', '/work/files/site/css/site.css', '/work/files/site/')).toBe(
      '/work/files/site/fonts/a.woff2',
    );
    expect(artifactResource('../../x.png', '/work/files/site/css/site.css', '/work/files/site/')).toBeNull();
  });

  it('reads a stylesheet or script only when the file is of that type', async () => {
    const files: Record<string, WorkspaceAsset> = {
      '/work/files/site/notes.md': asset('/work/files/site/notes.md', 'text/markdown', 'secret'),
      '/work/files/site/site.css': asset('/work/files/site/site.css', 'text/css; charset=utf-8', 'p{}'),
      '/work/files/site/app.js': asset('/work/files/site/app.js', 'text/javascript', 'run()'),
    };
    const asked: string[] = [];
    const resources = new ArtifactResources(
      page,
      async path => {
        asked.push(path);
        const found = files[path];
        if (!found) throw new Error('missing');
        return found;
      },
      false,
    );
    await expect(resources.text('/work/files/site/site.css', /^text\/css(?:;|$)/i)).resolves.toBe('p{}');
    await expect(resources.text('/work/files/site/notes.md', /^text\/css(?:;|$)/i)).rejects.toThrow();
    await expect(resources.text('/work/files/site/app.js', /^text\/css(?:;|$)/i)).rejects.toThrow();
    expect(await resources.css('@import "notes.md"; p { color: red }')).toBe(' p { color: red }');
    // The thumbnail asks for no web resource.
    await expect(resources.load('https://cdn.example.com/a.css')).rejects.toThrow();
    expect(asked).not.toContain('https://cdn.example.com/a.css');
  });

  it('fetches web resources once the user opens the page', async () => {
    const asked: string[] = [];
    const resources = new ArtifactResources(
      '/work/files/site/index.html',
      async path => {
        asked.push(path);
        return asset(path, 'text/css', 'p{}');
      },
      true,
    );
    await expect(resources.load('https://cdn.example.com/a.css')).resolves.toMatchObject({ mime: 'text/css' });
    expect(asked).toEqual(['https://cdn.example.com/a.css']);
  });
});

describe('the interactive frame', () => {
  it('removes WebRTC before the page code runs', () => {
    const bootstrap = readFileSync(join(import.meta.dirname, '..', 'public', 'artifact-interactive.html'), 'utf8');
    const removal = bootstrap.indexOf("'RTCPeerConnection', 'webkitRTCPeerConnection'");
    expect(removal).toBeGreaterThan(0);
    expect(bootstrap).toContain("'RTCDataChannel'");
    expect(removal).toBeLessThan(bootstrap.indexOf('addEventListener('));
  });
});
