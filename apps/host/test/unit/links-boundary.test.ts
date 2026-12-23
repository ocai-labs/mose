// The public network boundary (links/public-fetch.ts): which addresses and URLs the host reads, DNS answers checked
// before any request and again for each redirect; and what a preview takes from a page (links/preview.ts).
import { describe, expect, it, vi } from 'vitest';
import { LinkImageRegistry, LinkPreviewCache, linkPreviewCommand, parseLinkPreview } from '../../src/links/preview.ts';
import {
  isPublicAddress,
  type PublicFetchDependencies,
  publicUrl,
  readPublicResource,
} from '../../src/links/public-fetch.ts';

describe('public network boundary', () => {
  it.each([
    '127.0.0.1',
    '0.0.0.0',
    '10.1.2.3',
    '172.16.0.1',
    '192.168.1.2',
    '169.254.169.254',
    '100.64.0.1',
    '198.18.0.1',
    '192.0.2.1',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.1',
    '255.255.255.255',
    '::1',
    '::',
    'fe80::1',
    'fc00::1',
    '::ffff:127.0.0.1',
    '64:ff9b::7f00:1',
    '2001:db8::1',
    '2002:7f00:1::',
    '2001::1',
    '2001:20::1',
    '3fff::1',
  ])('rejects nonpublic address %s', address => expect(isPublicAddress(address)).toBe(false));
  it.each(['1.1.1.1', '8.8.8.8', '93.184.216.34', '2606:4700:4700::1111'])('accepts public address %s', address =>
    expect(isPublicAddress(address)).toBe(true),
  );
  it.each([
    'http://example.com',
    'https://localhost/x',
    'https://foo.local/x',
    'https://127.0.0.1/x',
    'https://2130706433/x',
    'https://0x7f000001/x',
    'https://[::ffff:127.0.0.1]/x',
    'https://user:password@example.com',
    'https://example.com:8443/x',
    'file:///etc/passwd',
  ])('rejects unsafe URL %s', url => expect(() => publicUrl(url)).toThrow());
  it('strips fragments and keeps a normal secure URL', () =>
    expect(publicUrl('https://example.com/a?q=x#fragment').href).toBe('https://example.com/a?q=x'));
  it('rejects mixed DNS answers before any request', async () => {
    const request = vi.fn();
    await expect(
      readPublicResource('https://example.com/a', 100, undefined, {
        resolve: async () => [
          { address: '1.1.1.1', family: 4 },
          { address: '127.0.0.1', family: 4 },
        ],
        request,
      }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(request).not.toHaveBeenCalled();
  });
  it('pins each request to a checked DNS result and validates redirect destinations afresh', async () => {
    const resolve = vi.fn(async (hostname: string) => [
      { address: hostname === 'cdn.example.com' ? '10.0.0.1' : '1.1.1.1', family: 4 },
    ]);
    const request = vi.fn<NonNullable<PublicFetchDependencies['request']>>(async () => ({
      status: 302,
      location: 'https://cdn.example.com/secret',
      bytes: Buffer.alloc(0),
      contentType: '',
    }));
    await expect(
      readPublicResource('https://example.com/a', 100, undefined, { resolve, request }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]![1]).toEqual({ address: '1.1.1.1', family: 4 });
    expect(resolve.mock.calls.map(call => call[0])).toEqual(['example.com', 'cdn.example.com']);
  });
  it('rejects redirects to insecure schemes and limits redirect loops', async () => {
    const resolve = async () => [{ address: '1.1.1.1', family: 4 }];
    await expect(
      readPublicResource('https://example.com', 100, undefined, {
        resolve,
        request: async () => ({ status: 302, location: 'http://example.com', bytes: Buffer.alloc(0), contentType: '' }),
      }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    const request = vi.fn<NonNullable<PublicFetchDependencies['request']>>(async () => ({
      status: 302,
      location: '/loop',
      bytes: Buffer.alloc(0),
      contentType: '',
    }));
    await expect(readPublicResource('https://example.com', 100, undefined, { resolve, request })).rejects.toMatchObject(
      { code: 'unavailable' },
    );
    expect(request).toHaveBeenCalledTimes(4);
  });
  it('enforces response limits and aborts a pending DNS lookup', async () => {
    await expect(
      readPublicResource('https://example.com', 3, undefined, {
        resolve: async () => [{ address: '1.1.1.1', family: 4 }],
        request: async () => ({ status: 200, bytes: Buffer.from('too large'), contentType: 'image/png' }),
      }),
    ).rejects.toMatchObject({ code: 'too_large' });
    const controller = new AbortController();
    const pending = readPublicResource('https://example.com', 100, controller.signal, {
      resolve: () => new Promise(() => {}),
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'unavailable' });
  });
});

describe('public rich content', () => {
  const resolve = async () => [{ address: '1.1.1.1', family: 4 }];
  it('extracts only bounded plain text metadata and safe image URLs', () => {
    const preview = parseLinkPreview(
      'https://example.com/article',
      '<title>Fallback</title><meta content="A &amp; B" property="og:title"><meta name="description" content="Hello &lt;b&gt;world&lt;/b&gt;"><meta property="og:image" content="/image.png">',
    );
    expect(preview).toEqual({
      url: 'https://example.com/article',
      title: 'A & B',
      description: 'Hello <b>world</b>',
      image: 'https://example.com/image.png',
      imagePath: `/api/link/image/${LinkImageRegistry.id('https://example.com/image.png')}`,
    });
    expect(
      parseLinkPreview('https://example.com', '<meta property="og:image" content="http://127.0.0.1">').image,
    ).toBeUndefined();
    expect(
      parseLinkPreview('https://example.com', `<meta property="og:title" content="${'x'.repeat(1000)}">`).title,
    ).toHaveLength(200);
  });
  it('returns correlated preview metadata and refuses non-HTML responses', async () => {
    const reply = await linkPreviewCommand(
      { requestId: 'preview-1', url: 'https://example.com' },
      undefined,
      {
        resolve,
        request: async () => ({
          status: 200,
          bytes: Buffer.from('<title>Example</title>'),
          contentType: 'text/html; charset=utf-8',
        }),
      },
      new LinkPreviewCache(),
    );
    expect(reply).toMatchObject({ t: 'link.result', requestId: 'preview-1', preview: { title: 'Example' } });
    expect(
      await linkPreviewCommand(
        { requestId: 'preview-2', url: 'https://example.com' },
        undefined,
        { resolve, request: async () => ({ status: 200, bytes: Buffer.from('x'), contentType: 'image/png' }) },
        new LinkPreviewCache(),
      ),
    ).toMatchObject({ error: { code: 'unavailable' } });
  });
  it('extracts declared site icons but rejects local, credentialed and executable metadata URLs', () => {
    expect(
      parseLinkPreview('https://example.com/article', '<link rel="shortcut icon" href="/favicon.png?a=1&amp;b=2">')
        .favicon,
    ).toBe('https://example.com/favicon.png?a=1&b=2');
    for (const bad of [
      'javascript:alert(1)',
      'data:image/png;base64,AAA',
      'http://example.com/icon.png',
      'https://127.0.0.1/icon.png',
      'https://user:pass@example.com/icon.png',
    ]) {
      expect(
        parseLinkPreview(
          'https://example.com',
          `<link rel="icon" href="${bad}"><meta property="og:image" content="${bad}">`,
        ),
      ).not.toHaveProperty('favicon');
      expect(parseLinkPreview('https://example.com', `<meta property="og:image" content="${bad}">`)).not.toHaveProperty(
        'image',
      );
    }
    expect(
      parseLinkPreview(
        'https://example.com',
        '<link rel="icon" href="javascript:bad"><link rel="apple-touch-icon" href="/apple.png">',
      ).favicon,
    ).toBe('https://example.com/apple.png');
  });
});
