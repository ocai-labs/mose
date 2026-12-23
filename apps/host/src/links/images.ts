// A link card's picture and site icon, served by the host (http.ts) so the page's CSP keeps
// `img-src 'self'` and no third party sees the user's address or cookies. Only URLs a preview named, or
// the user asked for with a click (the registry in preview.ts), are fetched, through the same SSRF-safe reader as previews; the bytes must be PNG, JPEG, WebP or
// GIF by their own signature (never SVG or ICO), and they are always re-encoded: first frame only, turned upright,
// pixels capped, 768 px wide at most (icons 64 px square), WebP at quality 80 with no metadata. The page never gets
// the site's own bytes.
import { setTimeout as sleep } from 'node:timers/promises';
import { type LinkImageRegistry, linkImageRegistry } from './preview.ts';
import { type PublicFetchDependencies, PublicResourceError, publicUrl, readPublicResource } from './public-fetch.ts';

export type LinkImageKind = 'image' | 'icon';
/** not_found: an id no preview named (or one forgotten). unavailable: the fetch failed or the bytes were refused. */
export class LinkImageError extends Error {
  readonly code: 'not_found' | 'unavailable' | 'busy';
  constructor(code: LinkImageError['code'], message: string) {
    super(message);
    this.code = code;
  }
}

/** Largest picture fetched, and the most pixels decoded from it. */
export const LINK_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const MAX_PIXELS = 40_000_000;
export const LINK_IMAGE_WIDTH = 768;
export const LINK_ICON_SIDE = 64;

/** The picture's type from its first bytes; SVG, ICO, HTML and everything else are undefined. */
export function sniffImage(bytes: Buffer): 'png' | 'jpeg' | 'webp' | 'gif' | undefined {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return 'png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (bytes.length >= 12 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP')
    return 'webp';
  if (bytes.length >= 6 && /^GIF8[79]a$/.test(bytes.toString('latin1', 0, 6))) return 'gif';
  return undefined;
}

/** Re-encodes a checked picture as WebP: the card's picture or a square icon. */
export async function transcodeLinkImage(bytes: Buffer, kind: LinkImageKind): Promise<Buffer> {
  const { default: sharp } = await import('sharp');
  const image = sharp(bytes, { animated: false, limitInputPixels: MAX_PIXELS }).rotate();
  const sized =
    kind === 'icon'
      ? image.resize(LINK_ICON_SIDE, LINK_ICON_SIDE, { fit: 'cover', position: 'centre' })
      : image.resize({ width: LINK_IMAGE_WIDTH, withoutEnlargement: true });
  return sized.webp({ quality: 80 }).toBuffer();
}

export interface LinkImagesOptions {
  registry?: LinkImageRegistry;
  fetch?: PublicFetchDependencies;
  /** Bytes of WebP kept, oldest dropped first. */
  cacheBytes?: number;
  /** Re-encodes at once; more wait in line (up to `queue`), and past that the host is busy. */
  transcodes?: number;
  queue?: number;
  /** Before the one retry when the public reader is busy. */
  retryMs?: number;
}

/** Fetches, checks, re-encodes and keeps link pictures by registry id; one fetch per picture however many ask. */
export class LinkImages {
  readonly #registry: LinkImageRegistry;
  readonly #fetch: PublicFetchDependencies;
  readonly #cacheBytes: number;
  readonly #transcodes: number;
  readonly #queue: number;
  readonly #retryMs: number;
  readonly #cache = new Map<string, Buffer>();
  #cached = 0;
  readonly #inflight = new Map<string, Promise<Buffer>>();
  #running = 0;
  readonly #waiting: (() => void)[] = [];

  constructor(options: LinkImagesOptions = {}) {
    this.#registry = options.registry ?? linkImageRegistry;
    this.#fetch = options.fetch ?? {};
    this.#cacheBytes = options.cacheBytes ?? 24 * 1024 * 1024;
    this.#transcodes = options.transcodes ?? 2;
    this.#queue = options.queue ?? 16;
    this.#retryMs = options.retryMs ?? 500;
  }

  /** Names a picture the user asked to see (a web picture in a reply): its path. Throws for a URL that is not public. */
  name(url: string): string {
    return `/api/link/image/${this.#registry.register(publicUrl(url).href)}`;
  }

  /** Whether a preview named this id. */
  known(id: string): boolean {
    return this.#registry.url(id) !== undefined;
  }

  /** The WebP for an id; rejects with LinkImageError. */
  read(kind: LinkImageKind, id: string): Promise<Buffer> {
    const url = this.#registry.url(id);
    if (!url) return Promise.reject(new LinkImageError('not_found', 'Unknown link image'));
    const key = `${kind}:${id}`;
    const hit = this.#cache.get(key);
    if (hit) {
      this.#cache.delete(key);
      this.#cache.set(key, hit);
      return Promise.resolve(hit);
    }
    const running = this.#inflight.get(key);
    if (running) return running;
    const work = this.#load(kind, url).then(bytes => {
      this.#keep(key, bytes);
      return bytes;
    });
    this.#inflight.set(key, work);
    void work.then(
      () => this.#inflight.delete(key),
      () => this.#inflight.delete(key),
    );
    return work;
  }

  async #load(kind: LinkImageKind, url: string): Promise<Buffer> {
    let resource: Awaited<ReturnType<typeof readPublicResource>> | undefined;
    for (let attempt = 0; !resource; attempt++) {
      try {
        resource = await readPublicResource(url, LINK_IMAGE_MAX_BYTES, undefined, this.#fetch);
      } catch (error) {
        if (error instanceof PublicResourceError && error.code === 'busy') {
          if (attempt > 0) throw new LinkImageError('busy', 'Too many link images at once');
          await sleep(this.#retryMs);
          continue;
        }
        throw new LinkImageError('unavailable', error instanceof Error ? error.message : 'The image cannot be read');
      }
    }
    if (!sniffImage(resource.bytes)) throw new LinkImageError('unavailable', 'Not a PNG, JPEG, WebP or GIF image');
    await this.#slot();
    try {
      return await transcodeLinkImage(resource.bytes, kind);
    } catch (error) {
      throw new LinkImageError('unavailable', error instanceof Error ? error.message : 'The image cannot be decoded');
    } finally {
      // The slot goes straight to the next in line, if any.
      const next = this.#waiting.shift();
      if (next) next();
      else this.#running--;
    }
  }

  /** A transcode slot: at once while fewer than `transcodes` run, else in line; a full line is busy. */
  async #slot(): Promise<void> {
    if (this.#running < this.#transcodes) {
      this.#running++;
      return;
    }
    if (this.#waiting.length >= this.#queue) throw new LinkImageError('busy', 'Too many link images at once');
    await new Promise<void>(resolve => this.#waiting.push(resolve));
  }

  #keep(key: string, bytes: Buffer) {
    if (bytes.length > this.#cacheBytes) return;
    this.#cache.set(key, bytes);
    this.#cached += bytes.length;
    for (const [oldest, value] of this.#cache) {
      if (this.#cached <= this.#cacheBytes) break;
      this.#cache.delete(oldest);
      this.#cached -= value.length;
    }
  }
}

/** The host's one instance, behind GET /api/link/(image|icon)/<id>. */
export const linkImages = new LinkImages();
