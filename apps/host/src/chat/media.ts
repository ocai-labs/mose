// Images and PDFs the model sees as the files themselves, not as text about them. A user message stores each one as a
// reference to its file in /work (a FilePart whose data is `mose-work:<path>`), so the transcript stays small and a
// deleted upload is not kept alive in it; before every model call the turn reads the files (resolveMedia), once per
// turn. Nothing is extracted or converted to text: the model is assumed to read images and PDFs, and a provider that
// refuses one fails the turn with its own error.
// What a part costs in the context window is estimated here too (mediaTokens): an image about IMAGE_TOKENS, a PDF
// PDF_PAGE_TOKENS a page, so the budget (context-budget.ts) sees a long PDF for what it is.
import type { FilePart, ModelMessage, TextPart } from 'ai';

export const MEDIA_SCHEME = 'mose-work:';
/** About what one image costs (a picture scaled to the model's largest size). */
export const IMAGE_TOKENS = 1600;
/** About what one PDF page costs: its picture and its text. */
export const PDF_PAGE_TOKENS = 2000;
/** One message's images and PDFs together may take at most this share of the context budget. */
export const MEDIA_SHARE = 0.8;
/** An image larger than this (bytes, or pixels on its longer side) is scaled down before it is sent. */
export const MAX_SENT_IMAGE_BYTES = 3_000_000;
export const MAX_SENT_IMAGE_SIDE = 2048;
const MAX_PIXELS = 100_000_000;

export const PDF_TYPE = 'application/pdf';
const IMAGE_TYPES: Record<string, string> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

/** The media type the model gets for an upload kind; undefined: the kind is not sent as a file. */
export const mediaTypeOf = (kind: string): string | undefined => (kind === 'pdf' ? PDF_TYPE : IMAGE_TYPES[kind]);

/** A file the model is shown: where it is, its name as the user sees it, its type and its estimated cost. */
export interface MediaRef {
  path: string;
  name: string;
  mediaType: string;
  tokens: number;
}

/** The part a user message stores: a reference resolveMedia replaces with the file's bytes. */
export function mediaPart(ref: MediaRef): FilePart {
  return {
    type: 'file',
    mediaType: ref.mediaType,
    filename: ref.name,
    data: `${MEDIA_SCHEME}${ref.path}`,
    providerOptions: { mose: { path: ref.path, tokens: ref.tokens } },
  };
}

/** The reference a stored part holds, or undefined for any other part. */
export function mediaRefOf(part: unknown): MediaRef | undefined {
  const value = part as Partial<FilePart> | undefined;
  if (value?.type !== 'file' || typeof value.data !== 'string' || !value.data.startsWith(MEDIA_SCHEME))
    return undefined;
  const mose = (value.providerOptions?.mose ?? {}) as { tokens?: unknown };
  const path = value.data.slice(MEDIA_SCHEME.length);
  const tokens = typeof mose.tokens === 'number' && mose.tokens > 0 ? mose.tokens : fallbackTokens(value.mediaType);
  return { path, name: value.filename ?? path.split('/').pop()!, mediaType: value.mediaType ?? '', tokens };
}

/** Resolved parts keep what their reference said (the bytes do not), for the budget and for trimming. */
const resolved = new WeakMap<object, MediaRef>();

const fallbackTokens = (mediaType: string | undefined) =>
  mediaType === PDF_TYPE ? 10 * PDF_PAGE_TOKENS : IMAGE_TOKENS;

/** What an image or file part costs, estimated; undefined for any other part. */
export function mediaTokens(part: unknown): number | undefined {
  const value = part as { type?: string; mediaType?: string; data?: unknown } | undefined;
  if (value?.type !== 'file' && value?.type !== 'image') return undefined;
  const known = resolved.get(value) ?? mediaRefOf(value);
  if (known) return known.tokens;
  if (value.type === 'file' && value.mediaType === PDF_TYPE) {
    const data = value.data;
    const bytes = typeof data === 'string' ? Math.floor((data.length * 3) / 4) : (data as Uint8Array)?.byteLength;
    return typeof bytes === 'number' ? pdfTokensBySize(bytes) : fallbackTokens(PDF_TYPE);
  }
  return IMAGE_TOKENS;
}

/** The reference a part came from (stored or resolved), for the marker that replaces it. */
export const mediaOrigin = (part: object): MediaRef | undefined => resolved.get(part) ?? mediaRefOf(part);

/** A PDF's pages: its page objects, else the largest page count its page tree states; undefined when neither shows. */
export function pdfPages(bytes: Uint8Array): number | undefined {
  const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1');
  const pages = text.match(/\/Type\s*\/Page(?![a-zA-Z])/g)?.length ?? 0;
  if (pages > 0) return pages;
  let count = 0;
  for (const match of text.matchAll(/\/Type\s*\/Pages\b[^>]*?\/Count\s+(\d+)|\/Count\s+(\d+)[^>]*?\/Type\s*\/Pages\b/g))
    count = Math.max(count, Number(match[1] ?? match[2]));
  return count > 0 ? count : undefined;
}

/** Without a page count (compressed page objects): about one page per 100 KB, at least one. */
const pdfTokensBySize = (bytes: number) => Math.max(1, Math.ceil(bytes / 100_000)) * PDF_PAGE_TOKENS;

/** A PDF's estimated cost: its pages, or its size when they cannot be counted. */
export function pdfTokens(bytes: Uint8Array): number {
  const pages = pdfPages(bytes);
  return pages ? pages * PDF_PAGE_TOKENS : pdfTokensBySize(bytes.byteLength);
}

/** The marker a removed or unreadable file leaves in its message. */
export function mediaNote(ref: MediaRef | undefined, why: 'trimmed' | 'deleted' | 'unreadable'): TextPart {
  const what = ref?.mediaType === PDF_TYPE ? 'PDF' : ref?.mediaType.startsWith('image/') ? 'image' : 'file';
  const named = ref ? `${what} “${ref.name}” (${ref.path})` : `attached ${what}`;
  const text =
    why === 'trimmed'
      ? `[The ${named} was removed here to save context. It is still saved in the workspace.]`
      : why === 'deleted'
        ? `[The ${named} was deleted, so it can no longer be shown.]`
        : `[The ${named} could not be read from the workspace right now.]`;
  return { type: 'text', text };
}

export interface MediaFiles {
  read(path: string): Promise<{ bytes: Uint8Array }>;
}

type Loaded = { bytes: Uint8Array; mediaType: string } | { missing: 'deleted' | 'unreadable' };

/**
 * Replaces every stored reference with its file's bytes (an image too large is scaled down first), reading each file
 * once for as long as the resolver lives (one turn). A file that is gone or cannot be read becomes a note saying so.
 * `changed` is false when there was nothing to replace (the messages are then returned as they came).
 */
export function mediaResolver(
  files: MediaFiles,
  log: (line: string) => void = () => {},
): (messages: readonly ModelMessage[]) => Promise<{ messages: ModelMessage[]; changed: boolean }> {
  const cache = new Map<string, Promise<Loaded>>();
  const load = (ref: MediaRef): Promise<Loaded> => {
    let loading = cache.get(ref.path);
    if (!loading) {
      loading = files.read(ref.path).then(
        async ({ bytes }) =>
          ref.mediaType.startsWith('image/') ? fitImage(bytes, ref.mediaType) : { bytes, mediaType: ref.mediaType },
        (error: unknown) => {
          const code = (error as { code?: unknown } | undefined)?.code;
          log(`[media] could not read an attached file: ${typeof code === 'string' ? code : 'error'}`);
          return { missing: code === 'not_found' ? ('deleted' as const) : ('unreadable' as const) };
        },
      );
      cache.set(ref.path, loading);
      // An unreadable file is tried again at the next step; a deleted one is not.
      void loading.then(result => {
        if ('missing' in result && result.missing === 'unreadable') cache.delete(ref.path);
      });
    }
    return loading;
  };
  return async messages => {
    let changed = false;
    const out = await Promise.all(
      messages.map(async message => {
        if (message.role !== 'user' || typeof message.content === 'string') return message;
        if (!message.content.some(part => mediaRefOf(part))) return message;
        changed = true;
        const content = await Promise.all(
          message.content.map(async part => {
            const ref = mediaRefOf(part);
            if (!ref) return part;
            const loaded = await load(ref);
            if ('missing' in loaded) return mediaNote(ref, loaded.missing);
            const file: FilePart = {
              type: 'file',
              mediaType: loaded.mediaType,
              filename: ref.name,
              data: loaded.bytes,
            };
            resolved.set(file, { ...ref, mediaType: loaded.mediaType });
            return file;
          }),
        );
        return { ...message, content };
      }),
    );
    return { messages: changed ? out : [...messages], changed };
  };
}

/**
 * An image as the model gets it: as it is when small enough, else a JPEG of at most MAX_SENT_IMAGE_SIDE pixels on
 * white. One that cannot be decoded goes as it is (the provider says what is wrong with it).
 */
export async function fitImage(
  bytes: Uint8Array,
  mediaType: string,
): Promise<{ bytes: Uint8Array; mediaType: string }> {
  try {
    const { default: sharp } = await import('sharp');
    const image = sharp(bytes, { animated: false, limitInputPixels: MAX_PIXELS });
    const { width = 0, height = 0 } = await image.metadata();
    if (bytes.byteLength <= MAX_SENT_IMAGE_BYTES && Math.max(width, height) <= MAX_SENT_IMAGE_SIDE)
      return { bytes, mediaType };
    const jpeg = await image
      .rotate()
      .resize(MAX_SENT_IMAGE_SIDE, MAX_SENT_IMAGE_SIDE, { fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 85 })
      .toBuffer();
    return { bytes: jpeg, mediaType: 'image/jpeg' };
  } catch {
    return { bytes, mediaType };
  }
}
