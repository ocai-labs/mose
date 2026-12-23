// Composer image attachments. Large images are downscaled and re-encoded here so a message stays a few MB at most; the
// host checks type and size again and makes the chat thumbnail itself.
import type { ClientMessageOf } from '@mose/protocol';
import { t } from '@/lib/i18n.ts';

/** An image as chat.send carries it (OutgoingImageSchema): a data URL and the file's name. */
export type OutgoingImage = NonNullable<ClientMessageOf<'chat.send'>['images']>[number];
/** An image waiting in the composer: what goes out, and a small picture for its tile. */
export type PreparedImage = OutgoingImage & { thumb: string };

export const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
/** Data URL characters per image. */
export const MAX_IMAGE_URL = 2_000_000;
const MAX_SIDE = 2048;
const THUMB_SIDE = 320;

/** Scale (w, h) down to fit a max side, never up. */
export function fitWithin(width: number, height: number, max: number): { width: number; height: number } {
  const scale = Math.min(1, max / Math.max(width, height, 1));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

const readDataUrl = (file: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });

/** JPEG on white, since JPEG has no alpha and transparent PNGs would turn black. */
function encode(bitmap: ImageBitmap, max: number, quality: number): string {
  const { width, height } = fitWithin(bitmap.width, bitmap.height, max);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d')!;
  context.fillStyle = '#fff';
  context.fillRect(0, 0, width, height);
  context.drawImage(bitmap, 0, 0, width, height);
  return canvas.toDataURL('image/jpeg', quality);
}

/** Small images keep their bytes (and GIF animation); others become a JPEG of at most 2048 px. */
export async function prepareImage(file: File): Promise<PreparedImage> {
  if (!IMAGE_TYPES.includes(file.type)) throw new Error(t('Only PNG, JPEG, WebP, and GIF images are supported'));
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new Error(t('Cannot read this image'));
  });
  try {
    let data =
      Math.max(bitmap.width, bitmap.height) <= MAX_SIDE && file.size <= 1_000_000 ? await readDataUrl(file) : '';
    for (const [side, quality] of [
      [MAX_SIDE, 0.85],
      [MAX_SIDE, 0.7],
      [1536, 0.7],
      [1024, 0.7],
    ] as const) {
      if (data && data.length <= MAX_IMAGE_URL) break;
      data = encode(bitmap, side, quality);
    }
    if (data.length > MAX_IMAGE_URL) throw new Error(t('Image is too large'));
    return { data, thumb: encode(bitmap, THUMB_SIDE, 0.8), ...(file.name ? { name: file.name } : {}) };
  } finally {
    bitmap.close();
  }
}
