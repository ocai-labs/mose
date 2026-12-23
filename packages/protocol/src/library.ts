// The Library and previews: the agent's documents, the files the user uploaded, and a workspace file's bytes (an
// image, a page, an Office file turned into PDF for reading). Every request carries a requestId its answer echoes;
// a host that has not built one answers `error` with code 'unavailable'.
import { z } from 'zod';
import { kindsOf, opt, str, tagged } from './shape.ts';

const requestId = str;

/** A document the agent wrote (/work/documents): docId is its path, title its file name, updatedAt its mtime (ISO),
 * size in bytes. */
export const DocListingSchema = z.object({
  docId: str,
  title: str,
  summary: str,
  updatedAt: str,
  size: z.number(),
});
export type DocListing = z.infer<typeof DocListingSchema>;

/** A document's current text, the answer to doc.get. */
export const DocContentSchema = z.object({ docId: str, title: str, updatedAt: str, markdown: str });
export type DocContent = z.infer<typeof DocContentSchema>;

/**
 * A file the user uploaded (attached to a message or added in the Library): path is its /work/uploads path and
 * identity, kind its type ('png', 'pdf', 'folder', …; a string so a newer kind does not break the listing), size in
 * bytes when known, uploadedAt ISO, conversation where it was attached ('main' or a topic id).
 */
export const UploadListingSchema = z.object({
  path: str,
  name: str,
  kind: str,
  size: opt(z.number()),
  uploadedAt: str,
  conversation: str,
  /** A folder: its file count and, when recorded, its files (paths inside it, with sizes). */
  files: opt(z.number()),
  members: opt(z.array(z.object({ path: str, size: z.number() }))),
  /** Deleted from the Library: left out of it, and message cards say the file was deleted. */
  deletedAt: opt(str),
});
export type UploadListing = z.infer<typeof UploadListingSchema>;

/** A file as uploaded: its name and bytes as base64. A file of a folder also carries its path inside the folder
 * ("letter/figures/logo.png"). The host checks type, content and size. */
export const UploadFileSchema = z.object({ name: str, data: str, path: opt(str) });
export type UploadFile = z.infer<typeof UploadFileSchema>;

/** A workspace file's bytes as a data URL, read by the host (never a local file URL). version: what asset.save must
 * name so it does not write over a newer file. */
export const WorkspaceAssetSchema = z.object({
  path: str,
  name: str,
  mime: str,
  size: z.number(),
  data: str,
  version: opt(str),
  kind: z.enum(['image', 'audio', 'video', 'html', 'text', 'file']),
});
export type WorkspaceAsset = z.infer<typeof WorkspaceAssetSchema>;

/** Why an asset could not be read or saved; message is worded by the host. */
export const AssetErrorSchema = z.object({ code: str, message: str });
export type AssetError = z.infer<typeof AssetErrorSchema>;

export const libraryClientMessages = [
  tagged('doc.list', { requestId }),
  tagged('doc.get', { requestId, docId: str }),
  /** The uploads, deleted ones included (with deletedAt); each of these answers uploads.listing. */
  tagged('uploads.list', { requestId }),
  /** Library → Upload: files (and folders, by path) saved with no message. */
  tagged('uploads.add', { requestId, files: z.array(UploadFileSchema) }),
  /** The name shown for the upload at `path` (the file in the workspace keeps its own). */
  tagged('uploads.rename', { requestId, path: str, name: str }),
  tagged('uploads.delete', { requestId, path: str }),
  /**
   * A workspace file's bytes, or a web page's dependency (an https URL a previewed HTML page or deck names). The
   * page confines what it asks for, but the host must enforce it itself, never trusting the path: a file path must be
   * inside /work after resolving, may contain no `..` segment, encoded separator or backslash, and must not reach
   * outside through a link. A URL is fetched only under the host's own policy (https only, no credentials, no private,
   * loopback or link-local addresses after DNS resolution, size and time limits), and the answer carries the MIME type
   * the bytes really are, which the page checks before reading a stylesheet or script.
   */
  tagged('asset.get', { requestId, path: str }),
  /**
   * An edited file (a sheet, a deck) written back; version: the one it was read at. Answers asset.result; a version
   * that is no longer current answers the error code 'conflict'. The same /work confinement as asset.get applies.
   */
  tagged('asset.save', { requestId, path: str, data: str, version: str }),
  /** An Office file as PDF for the preview; version: the file's, so a changed file is converted again. */
  tagged('office.preview', { requestId, path: str, version: opt(str) }),
] as const;

export const libraryServerMessages = [
  tagged('doc.listing', { requestId, docs: z.array(DocListingSchema) }),
  tagged('doc.content', { requestId, doc: DocContentSchema }),
  /**
   * Newest first. The answer to uploads.add also names the uploads it made (their paths), in the order the files were
   * sent, a folder once where its first file was: the page finds what it uploaded by path, never by name (the host
   * cleans names).
   */
  tagged('uploads.listing', { requestId, uploads: z.array(UploadListingSchema), added: opt(z.array(str)) }),
  tagged('asset.result', { requestId, asset: opt(WorkspaceAssetSchema), error: opt(AssetErrorSchema) }),
  tagged('office.result', { requestId, asset: opt(WorkspaceAssetSchema), error: opt(AssetErrorSchema) }),
] as const;

export const LIBRARY_KINDS = kindsOf(libraryClientMessages);
