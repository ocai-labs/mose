// A link card's Open Graph preview: the page's title, description, site name, picture and icon, read from its HTML
// (never executed, never returned as markup) in the page's own encoding. Pictures and icons are named to the registry
// by id, and the page fetches them through the host (images.ts, http.ts). Previews are cached by URL.
import { createHash } from 'node:crypto';
import type { LinkError, LinkPreview, ServerMessageOf } from '@mose/protocol';
import { type PublicFetchDependencies, PublicResourceError, publicUrl, readPublicResource } from './public-fetch.ts';

type LinkResult = ServerMessageOf<'link.result'>;

const decodeEntities = (value: string) =>
  value.replace(/&(?:amp|quot|apos|lt|gt|#\d{1,7}|#x[0-9a-f]{1,6});/gi, entity => {
    const known: Record<string, string> = { '&amp;': '&', '&quot;': '"', '&apos;': "'", '&lt;': '<', '&gt;': '>' };
    if (known[entity.toLowerCase()]) return known[entity.toLowerCase()]!;
    const numeric = entity.slice(2, -1),
      code = numeric[0]?.toLowerCase() === 'x' ? parseInt(numeric.slice(1), 16) : parseInt(numeric, 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
const textOnly = (value: string, limit: number) =>
  decodeEntities(value.replace(/<[^>]*>/g, ' '))
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strips C0 control characters and DEL from untrusted page text
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);

/**
 * The picture and icon URLs previews have named, by id: the image route fetches only these, so a page can never make
 * the host fetch a URL of its own choosing. An id is the URL's SHA-256, base64url, first 32 characters; the oldest of
 * more than 1000 are forgotten (a preview read again names its URLs again).
 */
export class LinkImageRegistry {
  readonly #urls = new Map<string, string>();
  readonly #limit: number;
  constructor(limit = 1000) {
    this.#limit = limit;
  }
  static id(url: string): string {
    return createHash('sha256').update(url).digest('base64url').slice(0, 32);
  }
  register(url: string): string {
    const id = LinkImageRegistry.id(url);
    this.#urls.delete(id);
    this.#urls.set(id, url);
    while (this.#urls.size > this.#limit) this.#urls.delete(this.#urls.keys().next().value!);
    return id;
  }
  url(id: string): string | undefined {
    return this.#urls.get(id);
  }
}
/** The host's one registry, shared by link previews and the image route. */
export const linkImageRegistry = new LinkImageRegistry();

const attributesOf = (tag: string) => {
  const attrs = new Map<string, string>();
  for (const attr of tag.matchAll(/([a-z_:][-a-z\d_:]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi))
    attrs.set(attr[1]!.toLowerCase(), attr[2] ?? attr[3] ?? attr[4] ?? '');
  return attrs;
};

/** Metadata only: fetched HTML is never executed or returned as markup to the preview card. */
export function parseLinkPreview(
  url: string,
  html: string,
  registry: LinkImageRegistry = linkImageRegistry,
): LinkPreview {
  const metadata = new Map<string, string>();
  for (const match of html.slice(0, 1024 * 1024).matchAll(/<meta\b[^>]{0,8192}>/gi)) {
    const attrs = attributesOf(match[0]);
    const key = (attrs.get('property') ?? attrs.get('name') ?? '').toLowerCase();
    if (key && attrs.has('content') && !metadata.has(key)) metadata.set(key, attrs.get('content')!);
  }
  const title = textOnly(
    metadata.get('og:title') ??
      metadata.get('twitter:title') ??
      /<title\b[^>]*>([^<]{0,8192})<\/title>/i.exec(html)?.[1] ??
      new URL(url).hostname,
    200,
  );
  const description = textOnly(metadata.get('og:description') ?? metadata.get('description') ?? '', 500);
  const site = textOnly(metadata.get('og:site_name') || metadata.get('application-name') || '', 80);
  let image: string | undefined;
  const rawImage = metadata.get('og:image') ?? metadata.get('og:image:url') ?? metadata.get('twitter:image');
  if (rawImage) {
    try {
      image = publicUrl(new URL(decodeEntities(rawImage), url).href).href;
    } catch {
      /* unsafe metadata URL */
    }
  }
  const imageAlt = image ? textOnly(metadata.get('og:image:alt') ?? metadata.get('twitter:image:alt') ?? '', 200) : '';
  let favicon: string | undefined;
  for (const match of html.slice(0, 1024 * 1024).matchAll(/<link\b[^>]{0,8192}>/gi)) {
    const attrs = attributesOf(match[0]);
    if (!/(?:^|\s)(?:icon|apple-touch-icon)(?:\s|$)/i.test(attrs.get('rel') ?? '') || !attrs.get('href')) continue;
    try {
      favicon = publicUrl(new URL(decodeEntities(attrs.get('href')!), url).href).href;
      break;
    } catch {
      /* unsafe icon URL; try the next declared icon */
    }
  }
  return {
    url,
    title: title || new URL(url).hostname,
    description,
    ...(image ? { image, imagePath: `/api/link/image/${registry.register(image)}` } : {}),
    ...(favicon ? { favicon, iconPath: `/api/link/icon/${registry.register(favicon)}` } : {}),
    ...(site ? { site } : {}),
    ...(imageAlt ? { imageAlt } : {}),
  };
}

/**
 * A page's text in its own encoding: a byte order mark, else the charset in Content-Type, else a `<meta charset>` or
 * `http-equiv` declaration in its first 4 KB, else UTF-8 (GBK, Shift_JIS, Big5… pages read right). An unknown label
 * falls through to the next.
 */
export function decodeHtml(bytes: Buffer, contentType: string): string {
  const bom =
    bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
      ? 'utf-8'
      : bytes[0] === 0xfe && bytes[1] === 0xff
        ? 'utf-16be'
        : bytes[0] === 0xff && bytes[1] === 0xfe
          ? 'utf-16le'
          : undefined;
  const declared = /;\s*charset\s*=\s*["']?([\w.:-]+)/i.exec(contentType)?.[1];
  const head = bytes.subarray(0, 4096).toString('latin1');
  let meta: string | undefined;
  for (const match of head.matchAll(/<meta\b[^>]{0,1024}>/gi)) {
    meta = /charset\s*=\s*["']?\s*([\w.:-]+)/i.exec(match[0])?.[1];
    if (meta) break;
  }
  for (const label of [bom, declared, meta, 'utf-8']) {
    if (!label) continue;
    try {
      return new TextDecoder(label).decode(bytes);
    } catch {
      /* a label this runtime does not know */
    }
  }
  return bytes.toString('utf8');
}

type PreviewReply = { preview: LinkPreview; error?: undefined } | { preview?: undefined; error: LinkError };
async function readPreview(
  url: unknown,
  deps: PublicFetchDependencies,
  registry: LinkImageRegistry,
): Promise<PreviewReply> {
  try {
    const resource = await readPublicResource(url, 1024 * 1024, undefined, deps);
    if (!/^text\/html(?:;|$)/i.test(resource.contentType))
      throw new PublicResourceError('unavailable', 'This link has no preview');
    const html = decodeHtml(resource.bytes, resource.contentType);
    return { preview: parseLinkPreview(resource.url, html, registry) };
  } catch (error) {
    const failure =
      error instanceof PublicResourceError
        ? error
        : new PublicResourceError('unavailable', 'The link preview could not be loaded');
    return { error: { code: failure.code, message: failure.message } };
  }
}

/**
 * Previews by the URL asked for, at most 500: a preview for an hour, a failure for five minutes, and a request for a
 * URL already being read waits for that read. A busy host is never remembered. A preview read from here names its
 * picture and icon to the registry again, so their ids stay known as long as it does.
 */
export class LinkPreviewCache {
  readonly #entries = new Map<string, { expires: number; reply: Promise<PreviewReply> }>();
  readonly #limit: number;
  readonly #now: () => number;
  constructor(options: { limit?: number; now?: () => number } = {}) {
    this.#limit = options.limit ?? 500;
    this.#now = options.now ?? Date.now;
  }
  read(url: string, load: () => Promise<PreviewReply>, registry: LinkImageRegistry): Promise<PreviewReply> {
    const hit = this.#entries.get(url);
    if (hit && hit.expires > this.#now()) {
      this.#entries.delete(url);
      this.#entries.set(url, hit);
      return hit.reply.then(reply => {
        if (reply.preview?.image) registry.register(reply.preview.image);
        if (reply.preview?.favicon) registry.register(reply.preview.favicon);
        return reply;
      });
    }
    const entry = { expires: Number.POSITIVE_INFINITY, reply: load() };
    this.#entries.delete(url);
    this.#entries.set(url, entry);
    while (this.#entries.size > this.#limit) this.#entries.delete(this.#entries.keys().next().value!);
    void entry.reply.then(reply => {
      if (this.#entries.get(url) !== entry) return;
      if (reply.error?.code === 'busy') this.#entries.delete(url);
      else entry.expires = this.#now() + (reply.preview ? 60 * 60_000 : 5 * 60_000);
    });
    return entry.reply;
  }
}
const sharedPreviews = new LinkPreviewCache();

/**
 * link.preview → link.result. One read per URL serves every page asking for it, so a page that goes away does not
 * cancel it (`_signal` is not passed on): the read has its own time limit (readPublicResource), and a page gone by
 * then gets nothing.
 */
export async function linkPreviewCommand(
  message: { requestId?: unknown; url?: unknown },
  _signal?: AbortSignal,
  deps: PublicFetchDependencies = {},
  cache: LinkPreviewCache = sharedPreviews,
  registry: LinkImageRegistry = linkImageRegistry,
): Promise<LinkResult> {
  const requestId =
    typeof message.requestId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(message.requestId) ? message.requestId : '';
  if (!requestId)
    return { t: 'link.result', requestId, error: { code: 'invalid_path', message: 'Invalid link request' } };
  const url = message.url;
  const reply =
    typeof url === 'string' && url.length <= 4096
      ? await cache.read(url, () => readPreview(url, deps, registry), registry)
      : await readPreview(url, deps, registry);
  return reply.preview
    ? { t: 'link.result', requestId, preview: reply.preview }
    : { t: 'link.result', requestId, error: reply.error };
}
