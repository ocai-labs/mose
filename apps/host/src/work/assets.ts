// A workspace file's bytes for the page's previews (asset.get), an edited file written back (asset.save), and a
// previewed page's web dependency. The page confines what it asks for, but the host enforces it here, never trusting
// the path: a file must be a /work path (paths.ts; the box's file service refuses links), and an https URL is read
// only under the host's own policy (links/public-fetch.ts: public addresses only, no credentials, size and time
// limits). The MIME type in the answer is what the bytes really are, which the page checks before reading a
// stylesheet or script.
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import type { AssetError, WorkspaceAsset } from '@mose/protocol';
import { PublicResourceError, publicUrl, readPublicResource } from '../links/public-fetch.ts';
import { WorkFileError, type WorkFileErrorCode, type WorkFiles, workFileMessage } from './files.ts';
import { uploadPath, WorkPathError, workPath } from './paths.ts';
import { displayName } from './upload-checks.ts';

export const MAX_ASSET_BYTES = 20 * 1024 * 1024;
/** An edited file written back (asset.save) is at most this large. */
export const MAX_ASSET_EDIT_BYTES = 2 * 1024 * 1024;
/** The files the page edits: pages, decks and sheets kept as JSON, and Markdown. */
const EDITABLE = /\.(?:html?|json|md)$/i;

type AssetKind = WorkspaceAsset['kind'];

/** A refused or failed asset request: code and message as asset.result carries them. */
export class AssetRefusal extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
  get answer(): AssetError {
    return { code: this.code, message: this.message };
  }
}

const OFFICE: Record<string, string> = {
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
/** Text files by extension: the MIME type the page reads them as. */
const TEXT: Record<string, string> = {
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.json': 'application/json',
  '.xml': 'application/xml',
};

/** A binary type known by its first bytes, or undefined. */
function binaryType(extension: string, bytes: Buffer): { mime: string; kind: AssetKind } | undefined {
  const starts = (magic: string | number[]) =>
    bytes
      .subarray(0, magic.length)
      .equals(typeof magic === 'string' ? Buffer.from(magic, 'latin1') : Buffer.from(magic));
  const at = (offset: number, magic: string) =>
    bytes.subarray(offset, offset + magic.length).toString('latin1') === magic;
  const result = (mime: string, kind: AssetKind) => ({ mime, kind });
  if (starts([137, 80, 78, 71, 13, 10, 26, 10])) return result('image/png', 'image');
  if (starts([255, 216, 255])) return result('image/jpeg', 'image');
  if (starts([0, 0, 1, 0])) return result('image/x-icon', 'image');
  if (starts('GIF87a') || starts('GIF89a')) return result('image/gif', 'image');
  if (starts('RIFF') && at(8, 'WEBP')) return result('image/webp', 'image');
  if (starts('RIFF') && at(8, 'WAVE')) return result('audio/wav', 'audio');
  if (starts('fLaC')) return result('audio/flac', 'audio');
  if (starts('OggS')) return extension === '.ogv' ? result('video/ogg', 'video') : result('audio/ogg', 'audio');
  if (starts('ID3') || (bytes.length > 2 && bytes[0] === 255 && (bytes[1]! & 0xe0) === 0xe0 && (bytes[1]! & 6) !== 0))
    return result('audio/mpeg', 'audio');
  if (at(4, 'ftyp')) {
    const brands = bytes.subarray(8, Math.min(bytes.length, 64)).toString('latin1');
    if (/avif|avis/.test(brands)) return result('image/avif', 'image');
    return extension === '.m4a' ? result('audio/mp4', 'audio') : result('video/mp4', 'video');
  }
  if (starts([26, 69, 223, 163]) && bytes.subarray(0, 4096).includes(Buffer.from('webm')))
    return extension === '.weba' ? result('audio/webm', 'audio') : result('video/webm', 'video');
  if (starts('%PDF-')) return result('application/pdf', 'file');
  if (starts([0x50, 0x4b, 0x03, 0x04]) && OFFICE[extension]) return result(OFFICE[extension], 'file');
  if (starts('wOF2')) return result('font/woff2', 'file');
  if (starts('wOFF')) return result('font/woff', 'file');
  if (starts('OTTO')) return result('font/otf', 'file');
  if (starts([0, 1, 0, 0]) && ['.ttf', '.ttc'].includes(extension)) return result('font/ttf', 'file');
  return undefined;
}

/**
 * What the bytes are: a binary type by its first bytes; UTF-8 text by the name's extension (an SVG only when it is
 * one); anything else is a download-only octet stream.
 */
export function assetType(name: string, bytes: Buffer): { mime: string; kind: AssetKind } {
  const extension = posix.extname(name).toLowerCase();
  const binary = binaryType(extension, bytes);
  if (binary) return binary;
  let text: string | undefined;
  if (!bytes.includes(0)) {
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      /* binary */
    }
  }
  if (text === undefined) return { mime: 'application/octet-stream', kind: 'file' };
  if (extension === '.svg' && /^\s*(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)?<svg(?:\s|>)/i.test(text))
    return { mime: 'image/svg+xml', kind: 'image' };
  if (extension === '.html' || extension === '.htm') return { mime: 'text/html; charset=utf-8', kind: 'html' };
  return { mime: `${TEXT[extension] ?? 'text/plain'}; charset=utf-8`, kind: 'text' };
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** The file service's error as an asset refusal with its code; `exists` cannot happen here and means it changed. */
function assetError(error: unknown): AssetRefusal {
  if (error instanceof AssetRefusal) return error;
  if (error instanceof WorkPathError) return new AssetRefusal('invalid_path', error.message);
  if (error instanceof PublicResourceError) return new AssetRefusal(error.code, error.message);
  if (error instanceof WorkFileError) {
    const code: WorkFileErrorCode = error.code === 'exists' ? 'conflict' : error.code;
    return new AssetRefusal(code, workFileMessage(code));
  }
  return new AssetRefusal('unavailable', workFileMessage('unavailable'));
}

const assetOf = (path: string, name: string, bytes: Buffer, version: string): WorkspaceAsset => ({
  path,
  name,
  ...assetType(name, bytes),
  size: bytes.length,
  data: bytes.toString('base64'),
  version,
});

export interface AssetsOptions {
  files: Pick<WorkFiles, 'read' | 'write'>;
  /** Reads a public https resource (links/public-fetch.ts by default; tests pass a fake). */
  fetchPublic?: typeof readPublicResource;
}

export class Assets {
  readonly #files: AssetsOptions['files'];
  readonly #fetch: typeof readPublicResource;
  readonly #saving = new Set<string>();

  constructor(options: AssetsOptions) {
    this.#files = options.files;
    this.#fetch = options.fetchPublic ?? readPublicResource;
  }

  /** A /work file or a public https resource; throws an AssetRefusal. */
  async get(value: string, signal?: AbortSignal): Promise<WorkspaceAsset> {
    try {
      if (/^https:/i.test(value)) {
        const resource = await this.#fetch(publicUrl(value).href, MAX_ASSET_BYTES, signal);
        const name = displayName(safeDecode(new URL(resource.url).pathname).split('/').pop() || 'download');
        const asset = assetOf(resource.url, name, resource.bytes, sha256(resource.bytes));
        // Text a URL's name does not type (a stylesheet service's /css?family=…): the server's word for CSS or a
        // script is taken, the bytes being text either way.
        const served = /^\s*(text\/css|(?:text|application)\/(?:x-)?javascript)\s*(?:;|$)/i.exec(resource.contentType);
        return asset.mime.startsWith('text/plain;') && served
          ? { ...asset, mime: `${served[1]!.toLowerCase()}; charset=utf-8` }
          : asset;
      }
      const path = workPath(value);
      const file = await this.#files.read(path, signal);
      return assetOf(path, displayName(posix.basename(path)), file.bytes, file.version);
    } catch (error) {
      throw assetError(error);
    }
  }

  /**
   * An opened HTML, JSON or Markdown file written back over the version it was read at; a newer file answers
   * `conflict` (checked here and again inside the box, so a change between the two is still caught). An upload is
   * never changed in place (/api/work/file serves it as immutable): one under /work/uploads is refused.
   */
  async save(value: string, data: string, version: string, signal?: AbortSignal): Promise<WorkspaceAsset> {
    let path: string;
    try {
      path = workPath(value);
    } catch (error) {
      throw assetError(error);
    }
    if (uploadPath(path))
      throw new AssetRefusal('forbidden', 'Uploaded files are kept as they were sent and cannot be changed.');
    if (!EDITABLE.test(path) || !/^[a-f0-9]{64}$/.test(version))
      throw new AssetRefusal('invalid_request', 'Only an opened HTML, JSON or Markdown file can be saved.');
    if (Buffer.byteLength(data) > MAX_ASSET_EDIT_BYTES)
      throw new AssetRefusal('too_large', 'Edited files cannot be larger than 2 MB.');
    if (/\.json$/i.test(path))
      try {
        JSON.parse(data);
      } catch {
        throw new AssetRefusal('invalid_request', 'The edited file is not valid JSON.');
      }
    if (this.#saving.has(path)) throw new AssetRefusal('busy', workFileMessage('busy'));
    this.#saving.add(path);
    try {
      const current = await this.#files.read(path, signal);
      if (sha256(current.bytes) !== version) throw new AssetRefusal('conflict', workFileMessage('conflict'));
      const bytes = Buffer.from(data, 'utf8');
      const written = await this.#files.write(path, bytes, { expectedVersion: version, ...(signal ? { signal } : {}) });
      return assetOf(path, displayName(posix.basename(path)), bytes, written.version);
    } catch (error) {
      throw assetError(error);
    } finally {
      this.#saving.delete(path);
    }
  }
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
