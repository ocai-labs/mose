// Link cards: the preview's site, picture alt and encoding, the preview cache, the pictures the host serves for them
// (links/preview.ts, links/images.ts, links/http.ts), and link.preview over the page's socket (server/pages.ts).
import { mkdtempSync } from 'node:fs';
import type http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LinkImageError, LinkImages, sniffImage } from '../../src/links/images.ts';
import {
  decodeHtml,
  LinkImageRegistry,
  LinkPreviewCache,
  linkPreviewCommand,
  parseLinkPreview,
} from '../../src/links/preview.ts';
import type { PublicFetchDependencies, PublicResponse } from '../../src/links/public-fetch.ts';
import { Accounts } from '../../src/server/accounts.ts';
import { createHostServer } from '../../src/server/http.ts';
import { Pages, type PagesDeps } from '../../src/server/pages.ts';
import { VncBridge } from '../../src/server/vnc.ts';
import { conversationsHarness } from './helpers/harness.ts';

const resolve = async () => [{ address: '1.1.1.1', family: 4 }];
const html = (body: string | Buffer, contentType = 'text/html; charset=utf-8'): PublicResponse => ({
  status: 200,
  bytes: Buffer.isBuffer(body) ? body : Buffer.from(body),
  contentType,
});
const fetching = (answer: (url: URL) => PublicResponse | Promise<PublicResponse>) => {
  const request = vi.fn<NonNullable<PublicFetchDependencies['request']>>(async url => answer(url));
  return { deps: { resolve, request }, request };
};
const picture = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: '#3366cc' } })
    .png()
    .toBuffer();
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

describe('link previews', () => {
  it('read the site name from og:site_name, else application-name, as plain text of at most 80 characters', () => {
    expect(parseLinkPreview('https://a.com', '<meta property="og:site_name" content="GitHub &amp; Co">').site).toBe(
      'GitHub & Co',
    );
    expect(parseLinkPreview('https://a.com', '<meta name="application-name" content="  Docs\n\t Site ">').site).toBe(
      'Docs Site',
    );
    expect(
      parseLinkPreview('https://a.com', `<meta property="og:site_name" content="${'x'.repeat(200)}">`).site,
    ).toHaveLength(80);
    expect(parseLinkPreview('https://a.com', '<title>A</title>')).not.toHaveProperty('site');
  });

  it("read the picture's alt text, and name the picture and icon by registry id", () => {
    const registry = new LinkImageRegistry();
    const preview = parseLinkPreview(
      'https://a.com/post',
      '<meta property="og:image" content="/card.png"><meta property="og:image:alt" content="A blue  card"><link rel="icon" href="/favicon.png">',
      registry,
    );
    const imageId = LinkImageRegistry.id('https://a.com/card.png');
    const iconId = LinkImageRegistry.id('https://a.com/favicon.png');
    expect(imageId).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(preview).toMatchObject({
      imageAlt: 'A blue card',
      imagePath: `/api/link/image/${imageId}`,
      iconPath: `/api/link/icon/${iconId}`,
    });
    expect(registry.url(imageId)).toBe('https://a.com/card.png');
    expect(registry.url(iconId)).toBe('https://a.com/favicon.png');
    // No picture, no alt and no path.
    expect(
      parseLinkPreview('https://a.com', '<meta property="og:image:alt" content="x">', registry),
    ).not.toHaveProperty('imageAlt');
  });

  it('forget the oldest ids past their limit', () => {
    const registry = new LinkImageRegistry(2);
    const [a, b] = [registry.register('https://a.com/1.png'), registry.register('https://a.com/2.png')];
    registry.register('https://a.com/1.png');
    registry.register('https://a.com/3.png');
    expect(registry.url(a)).toBe('https://a.com/1.png');
    expect(registry.url(b)).toBeUndefined();
  });

  it('decode a page in its own encoding: header, then <meta charset>, then http-equiv, then UTF-8', async () => {
    const gbk = Buffer.from([0xc4, 0xe3, 0xba, 0xc3]); // 你好
    const sjis = Buffer.from([0x82, 0xb1, 0x82, 0xf1, 0x82, 0xc9, 0x82, 0xbf, 0x82, 0xcd]); // こんにちは
    const page = (head: string, title: Buffer) =>
      Buffer.concat([Buffer.from(`<html><head>${head}<title>`), title, Buffer.from('</title></head></html>')]);
    expect(decodeHtml(page('<meta charset="gbk">', gbk), 'text/html')).toContain('你好');
    expect(decodeHtml(page('', gbk), 'text/html; charset=GBK')).toContain('你好');
    expect(
      decodeHtml(page('<meta http-equiv="Content-Type" content="text/html; charset=Shift_JIS">', sjis), 'text/html'),
    ).toContain('こんにちは');
    expect(decodeHtml(page('<meta charset="no-such-charset">', Buffer.from('é')), 'text/html')).toContain('é');
    const { deps } = fetching(() => html(page('<meta charset="gb2312">', gbk), 'text/html'));
    expect(
      await linkPreviewCommand({ requestId: 'r', url: 'https://a.cn' }, undefined, deps, new LinkPreviewCache()),
    ).toMatchObject({ preview: { title: '你好' } });
  });

  it('are kept: a preview for an hour, a failure for five minutes, and one read serves every request in flight', async () => {
    let now = 0;
    const cache = new LinkPreviewCache({ now: () => now });
    let answer = html('<title>One</title>');
    const { deps, request } = fetching(() => answer);
    const ask = () => linkPreviewCommand({ requestId: 'r', url: 'https://a.com' }, undefined, deps, cache);
    const [first, second] = await Promise.all([ask(), ask()]);
    expect(first).toMatchObject({ preview: { title: 'One' } });
    expect(second).toEqual(first);
    expect(request).toHaveBeenCalledTimes(1);
    answer = html('<title>Two</title>');
    now += 59 * 60_000;
    expect(await ask()).toMatchObject({ preview: { title: 'One' } });
    now += 2 * 60_000;
    expect(await ask()).toMatchObject({ preview: { title: 'Two' } });
    expect(request).toHaveBeenCalledTimes(2);

    const failing = fetching(() => html('x', 'image/png'));
    const askFailing = () =>
      linkPreviewCommand({ requestId: 'r', url: 'https://b.com' }, undefined, failing.deps, cache);
    expect(await askFailing()).toMatchObject({ error: { code: 'unavailable' } });
    now += 4 * 60_000;
    await askFailing();
    expect(failing.request).toHaveBeenCalledTimes(1);
    now += 2 * 60_000;
    await askFailing();
    expect(failing.request).toHaveBeenCalledTimes(2);
  });

  it('keep at most their limit, the oldest going first', async () => {
    const cache = new LinkPreviewCache({ limit: 2 });
    const { deps, request } = fetching(url => html(`<title>${url.hostname}</title>`));
    const ask = (url: string) => linkPreviewCommand({ requestId: 'r', url }, undefined, deps, cache);
    await ask('https://a.com');
    await ask('https://b.com');
    await ask('https://c.com');
    await ask('https://c.com');
    await ask('https://b.com');
    expect(request).toHaveBeenCalledTimes(3);
    await ask('https://a.com');
    expect(request).toHaveBeenCalledTimes(4);
  });
});

describe('link images', () => {
  const setup = (answer: (url: URL) => PublicResponse | Promise<PublicResponse>) => {
    const registry = new LinkImageRegistry();
    const { deps, request } = fetching(answer);
    const images = new LinkImages({ registry, fetch: deps, retryMs: 1 });
    const id = registry.register('https://a.com/card.png');
    return { registry, images, request, id };
  };

  it('sniff PNG, JPEG, WebP and GIF from their bytes, and nothing else', async () => {
    expect(sniffImage(await picture(4, 4))).toBe('png');
    expect(
      sniffImage(
        await sharp(await picture(4, 4))
          .jpeg()
          .toBuffer(),
      ),
    ).toBe('jpeg');
    expect(
      sniffImage(
        await sharp(await picture(4, 4))
          .webp()
          .toBuffer(),
      ),
    ).toBe('webp');
    expect(
      sniffImage(
        await sharp(await picture(4, 4))
          .gif()
          .toBuffer(),
      ),
    ).toBe('gif');
    expect(sniffImage(SVG)).toBeUndefined();
    expect(sniffImage(Buffer.from('<!doctype html><html>'))).toBeUndefined();
    expect(sniffImage(Buffer.from([0, 0, 1, 0, 1, 0]))).toBeUndefined(); // ICO
  });

  it('come out as WebP at most 768 wide, without enlarging, and icons 64 px square', async () => {
    const big = await picture(1200, 600);
    const { images, id } = setup(() => ({ status: 200, bytes: big, contentType: 'image/png' }));
    const card = await sharp(await images.read('image', id)).metadata();
    expect(card).toMatchObject({ format: 'webp', width: 768, height: 384 });
    const icon = await sharp(await images.read('icon', id)).metadata();
    expect(icon).toMatchObject({ format: 'webp', width: 64, height: 64 });
    const small = await picture(300, 200);
    const other = setup(() => ({ status: 200, bytes: small, contentType: 'image/png' }));
    expect(await sharp(await other.images.read('image', other.id)).metadata()).toMatchObject({ width: 300 });
  });

  it('refuse an id no preview named, SVG, HTML and pictures over 5 MB', async () => {
    const unknown = setup(async () => html('x'));
    await expect(unknown.images.read('image', 'A'.repeat(32))).rejects.toMatchObject({ code: 'not_found' });
    expect(unknown.request).not.toHaveBeenCalled();
    for (const bytes of [SVG, Buffer.from('<!doctype html><title>x</title>')]) {
      const { images, id } = setup(() => ({ status: 200, bytes, contentType: 'image/png' }));
      await expect(images.read('image', id)).rejects.toMatchObject({ code: 'unavailable' });
    }
    const { images, id } = setup(() => ({
      status: 200,
      bytes: Buffer.alloc(5 * 1024 * 1024 + 1),
      contentType: 'image/png',
    }));
    await expect(images.read('image', id)).rejects.toBeInstanceOf(LinkImageError);
  });

  it('do not follow a redirect to a private address', async () => {
    const { images, id, request } = setup(() => ({
      status: 302,
      location: 'https://10.0.0.1/card.png',
      bytes: Buffer.alloc(0),
      contentType: '',
    }));
    await expect(images.read('image', id)).rejects.toMatchObject({ code: 'unavailable' });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('are fetched once: later reads come from the cache, and reads in flight share one fetch', async () => {
    const bytes = await picture(100, 50);
    const { images, id, request } = setup(() => ({ status: 200, bytes, contentType: 'image/png' }));
    const [a, b] = await Promise.all([images.read('image', id), images.read('image', id)]);
    expect(a.equals(b)).toBe(true);
    expect(request).toHaveBeenCalledTimes(1);
    expect((await images.read('image', id)).equals(a)).toBe(true);
    expect(request).toHaveBeenCalledTimes(1);
    // The icon is its own picture.
    await images.read('icon', id);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('are busy when every transcode slot and the line are taken', async () => {
    const registry = new LinkImageRegistry();
    const bytes = await picture(10, 10);
    const { deps } = fetching(() => ({ status: 200, bytes, contentType: 'image/png' }));
    const images = new LinkImages({ registry, fetch: deps, transcodes: 0, queue: 0 });
    await expect(images.read('image', registry.register('https://a.com/x.png'))).rejects.toMatchObject({
      code: 'busy',
    });
  });
});

/** The host's server with its own link images and link previews; `signIn` gives a session cookie. */
async function serve(options: { images?: LinkImages; linkPreview?: PagesDeps['linkPreview'] } = {}) {
  const accounts = new Accounts();
  const h = conversationsHarness([]);
  const pages = new Pages({
    conversations: h.conversations,
    agentName: () => 'Mose',
    model: () => ({}),
    holder: () => 'none',
    takeover: () => {},
    handBack: () => {},
    sessionActive: id => accounts.isActive(id),
    ...(options.linkPreview ? { linkPreview: options.linkPreview } : {}),
    log: () => {},
  });
  const vnc = new VncBridge({
    spawn: () => {
      throw new Error('no box');
    },
    sessionActive: id => accounts.isActive(id),
    log: () => {},
  });
  const server = createHostServer({
    accounts,
    pages,
    vnc,
    webDist: mkdtempSync(join(tmpdir(), 'mose-links-')),
    ...(options.images ? { linkImages: options.images } : {}),
    log: () => {},
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const setup = await fetch(`${base}/api/auth/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ username: 'owner', password: 'correct horse 1' }),
  });
  expect(setup.status).toBe(204);
  const cookie = setup.headers.get('set-cookie')!.split(';')[0]!;
  const get = async (path: string, method = 'GET') => {
    const res = await fetch(`${base}${path}`, { method, headers: { cookie } });
    return { status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer()) };
  };
  return { base, cookie, get, pages };
}
const servers: http.Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise(resolve => server.close(resolve));
});

describe('GET /api/link/(image|icon)/<id>', () => {
  it('needs a session, and answers WebP with locked-down headers', async () => {
    const registry = new LinkImageRegistry();
    const bytes = await picture(1000, 500);
    const { deps, request } = fetching(() => ({ status: 200, bytes, contentType: 'image/png' }));
    const id = registry.register('https://a.com/card.png');
    const { base, get } = await serve({ images: new LinkImages({ registry, fetch: deps }) });

    expect((await fetch(`${base}/api/link/image/${id}`)).status).toBe(401);
    expect((await fetch(`${base}/api/link/image/${id}`, { headers: { cookie: 'mose_session=x' } })).status).toBe(401);
    expect(request).not.toHaveBeenCalled();

    const answer = await get(`/api/link/image/${id}`);
    expect(answer.status).toBe(200);
    expect(answer.headers).toMatchObject({
      'content-type': 'image/webp',
      'content-length': String(answer.body.length),
      'cache-control': 'private, max-age=86400',
      'x-content-type-options': 'nosniff',
      'cross-origin-resource-policy': 'same-origin',
      'content-security-policy': "sandbox; default-src 'none'",
      'referrer-policy': 'no-referrer',
    });
    expect(await sharp(answer.body).metadata()).toMatchObject({ format: 'webp', width: 768 });
    const head = await get(`/api/link/icon/${id}`, 'HEAD');
    expect(head.status).toBe(200);
    expect(head.body.length).toBe(0);
    expect((await get(`/api/link/image/${id}`, 'POST')).status).toBe(405);
  });

  it('answers 404 for an unknown id or path, 502 for a refused picture, 503 with Retry-After when busy', async () => {
    const registry = new LinkImageRegistry();
    const { deps } = fetching(() => ({ status: 200, bytes: SVG, contentType: 'image/svg+xml' }));
    const id = registry.register('https://a.com/logo.svg');
    const { get } = await serve({ images: new LinkImages({ registry, fetch: deps }) });
    expect((await get(`/api/link/image/${'B'.repeat(32)}`)).status).toBe(404);
    expect((await get('/api/link/image/short')).status).toBe(404);
    expect((await get(`/api/link/other/${id}`)).status).toBe(404);
    expect((await get(`/api/link/image/${id}`)).status).toBe(502);

    const busy = {
      read: async () => {
        throw new LinkImageError('busy', 'Too many');
      },
    } as unknown as LinkImages;
    const other = await serve({ images: busy });
    const answer = await other.get(`/api/link/image/${id}`);
    expect(answer.status).toBe(503);
    expect(answer.headers['retry-after']).toBe('2');
  });
});

describe('POST /api/link/image', () => {
  it('names a web picture for a signed-in page only, and refuses what is not public', async () => {
    const registry = new LinkImageRegistry();
    const bytes = await picture(100, 50);
    const { deps, request } = fetching(() => ({ status: 200, bytes, contentType: 'image/png' }));
    const { base, cookie, get } = await serve({ images: new LinkImages({ registry, fetch: deps }) });
    const post = (body: unknown, headers: Record<string, string> = { cookie }) =>
      fetch(`${base}/api/link/image`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });
    const url = 'https://a.com/cat.png';
    expect((await post({ url }, {})).status).toBe(401);
    expect((await post({ url }, { cookie, origin: 'https://evil.example' })).status).toBe(403);
    expect((await get('/api/link/image')).status).toBe(405);
    for (const bad of [{}, null, { url: 'http://a.com/cat.png' }, { url: 'https://127.0.0.1/cat.png' }])
      expect((await post(bad)).status).toBe(400);
    const answer = await post({ url });
    expect(answer.status).toBe(200);
    const { path } = (await answer.json()) as { path: string };
    expect(path).toBe(`/api/link/image/${LinkImageRegistry.id(url)}`);
    // Naming it fetches nothing; showing it does.
    expect(request).not.toHaveBeenCalled();
    expect((await get(path)).status).toBe(200);
  });
});

describe('link.preview over /ws', () => {
  async function socket(linkPreview: PagesDeps['linkPreview']) {
    const { base, cookie } = await serve({ linkPreview });
    const ws = new WebSocket(`${base.replace('http', 'ws')}/ws`, { headers: { origin: base, cookie } } as never);
    const messages: any[] = [];
    ws.onmessage = event => messages.push(JSON.parse(String(event.data)));
    await new Promise(resolve => {
      ws.onopen = resolve;
    });
    ws.send(JSON.stringify({ t: 'hello', protocol: 1 }));
    await until(() => messages.length >= 4);
    messages.length = 0;
    return { ws, messages };
  }

  it('answers link.result with the preview, echoing the requestId', async () => {
    const { deps } = fetching(() => html('<title>Example</title><meta property="og:site_name" content="Ex">'));
    const cache = new LinkPreviewCache();
    const { ws, messages } = await socket(message => linkPreviewCommand(message, undefined, deps, cache));
    ws.send(JSON.stringify({ t: 'link.preview', requestId: 'r1', url: 'https://example.com' }));
    await until(() => messages.length >= 1);
    expect(messages[0]).toEqual({
      t: 'link.result',
      requestId: 'r1',
      preview: { url: 'https://example.com/', title: 'Example', description: '', site: 'Ex' },
    });
    ws.close();
  });

  it('reads at most two previews at once for a page, answering busy past that', async () => {
    const waiting: (() => void)[] = [];
    const { ws, messages } = await socket(
      message =>
        new Promise(resolve => {
          waiting.push(() =>
            resolve({ t: 'link.result', requestId: message.requestId, preview: { url: message.url, title: 'x' } }),
          );
        }),
    );
    for (const id of ['a', 'b', 'c'])
      ws.send(JSON.stringify({ t: 'link.preview', requestId: id, url: `https://${id}.com` }));
    await until(() => messages.length >= 1);
    expect(messages[0]).toMatchObject({ t: 'link.result', requestId: 'c', error: { code: 'busy' } });
    for (const done of waiting) done();
    await until(() => messages.length >= 3);
    expect(messages.slice(1).map(m => m.requestId)).toEqual(['a', 'b']);
    ws.close();
  });
});

async function until(check: () => boolean, ms = 3000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not reached in time');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
