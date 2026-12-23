// Images a page sends with a message (chat.send and topic.create `images`, protocol OutgoingImageSchema): data URLs,
// checked here before anything reaches the box. Only PNG, JPEG, WebP and GIF whose first bytes match the type the URL
// declares, each at most MAX_IMAGE_URL characters (about 1.5 MB), at most MAX_IMAGES a message: the limits the web and
// iOS composers already scale pictures to. The host saves each one as an upload (uploads.ts) and makes the small
// thumbnail the chat shows (the page's own is not trusted); the model gets the saved file (chat/media.ts).
import { type ClientMessageOf, MAX_IMAGES } from '@mose/protocol';
import { displayName, type IMAGE_KINDS, imageKindOf, safeFileName, UploadRefusal } from './upload-checks.ts';

export { MAX_IMAGES };

type ImageKind = (typeof IMAGE_KINDS)[number];
/** An image as chat.send carries it (OutgoingImageSchema). */
export type OutgoingImage = NonNullable<ClientMessageOf<'chat.send'>['images']>[number];

/** Data URL characters per image: about 1.5 MB of picture. */
export const MAX_IMAGE_URL = 2_000_000;
/** The thumbnail kept with the message: a JPEG of at most THUMB_SIDE pixels, at most MAX_THUMB_URL characters. */
export const THUMB_SIDE = 320;
export const MAX_THUMB_URL = 64_000;
const MAX_PIXELS = 100_000_000;
const DATA_URL = /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/;

/** An image the host accepted from the page, not yet in the box. */
export interface IncomingImage {
  /** The name the Library lists it under, with the extension of what was actually sent. */
  name: string;
  safeName: string;
  kind: ImageKind;
  bytes: Buffer;
}

export const INVALID_IMAGE = 'Invalid image: only PNG, JPEG, WebP, or GIF up to 1.5 MB are supported.';

/**
 * The name a saved image is listed under: the picked file's name with the extension of what was actually sent (the
 * page may have re-encoded it as JPEG), or "image.<ext>" without one.
 */
export function imageName(name: string | undefined, kind: ImageKind): string {
  const ext = kind === 'jpeg' ? 'jpg' : kind;
  const shown = name ? displayName(name.slice(0, 1000)) : '';
  if (!shown || shown === '.' || shown === '..') return `image.${ext}`;
  const dot = shown.lastIndexOf('.');
  const current = dot > 0 ? shown.slice(dot + 1).toLowerCase() : '';
  if (current === kind || current === ext) return shown;
  return `${dot > 0 ? shown.slice(0, dot) : shown}.${ext}`;
}

/** What a page sent; throws an UploadRefusal it can show. */
export function parseImages(sent: readonly OutgoingImage[]): IncomingImage[] {
  if (sent.length > MAX_IMAGES) throw new UploadRefusal(`You can attach up to ${MAX_IMAGES} images.`);
  return sent.map(image => {
    const match = image.data.length <= MAX_IMAGE_URL ? DATA_URL.exec(image.data) : null;
    if (!match || match[2]!.length % 4 !== 0) throw new UploadRefusal(INVALID_IMAGE);
    const declared = match[1] as ImageKind;
    const bytes = Buffer.from(match[2]!, 'base64');
    if (!bytes.length || imageKindOf(bytes) !== declared) throw new UploadRefusal(INVALID_IMAGE);
    const name = imageName(image.name, declared);
    return { name, safeName: safeFileName(name, declared), kind: declared, bytes };
  });
}

/** The chat's thumbnail as a data URL: a JPEG on white, smaller until it fits MAX_THUMB_URL. */
export async function thumbnail(bytes: Buffer): Promise<string> {
  const { default: sharp } = await import('sharp');
  try {
    for (const [side, quality] of [
      [THUMB_SIDE, 80],
      [THUMB_SIDE, 60],
      [200, 60],
    ] as const) {
      const jpeg = await sharp(bytes, { animated: false, limitInputPixels: MAX_PIXELS })
        .rotate()
        .resize(side, side, { fit: 'inside', withoutEnlargement: true })
        .flatten({ background: '#ffffff' })
        .jpeg({ quality })
        .toBuffer();
      const url = `data:image/jpeg;base64,${jpeg.toString('base64')}`;
      if (url.length <= MAX_THUMB_URL) return url;
    }
  } catch {
    throw new UploadRefusal('Cannot read this image.');
  }
  throw new UploadRefusal('Cannot read this image.');
}
