// The Library: pure helpers (filtering, categories, sorting, a folder's tree).
import type { ChatItem, DocListing, UploadListing } from '@mose/protocol';
import { attachmentLabel, type FileKind } from './chat/attachments.ts';
import { t } from './i18n.ts';

/** Title + summary contain every word of the filter (case-insensitive); newest first. */
export function filterDocs(docs: readonly DocListing[], filter: string): DocListing[] {
  const words = filter.toLocaleLowerCase().split(/\s+/u).filter(Boolean);
  return docs
    .filter(doc => {
      const text = `${doc.title}\n${doc.summary}`.toLocaleLowerCase();
      return words.every(word => text.includes(word));
    })
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** System files whose path contains every word of the query (case-insensitive), in path order. */
export function filterFiles<T extends { path: string }>(files: readonly T[], query: string): T[] {
  const words = query.toLocaleLowerCase().split(/\s+/u).filter(Boolean);
  return files
    .filter(file => words.every(word => file.path.toLocaleLowerCase().includes(word)))
    .sort((a, b) => a.path.localeCompare(b.path));
}

/** The upload kinds the Library shows under Images (the host's IMAGE_KINDS). */
export const IMAGE_KINDS: readonly string[] = ['png', 'jpeg', 'webp', 'gif'];
const newestUpload = (a: UploadListing, b: UploadListing) =>
  b.uploadedAt.localeCompare(a.uploadedAt) || a.path.localeCompare(b.path);

/** Where an upload goes in the Library: Files (Documents, Folders, Other files) or Media (Images, Videos, Audio). */
export type UploadCategory = 'documents' | 'folders' | 'other' | 'images' | 'videos' | 'audio';
const DOCUMENT_KINDS = new Set(['pdf', 'docx', 'xlsx', 'pptx', 'txt', 'md', 'csv', 'tsv', 'json', 'text']);
const VIDEO_EXTENSIONS = new Set(['mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi']);
const AUDIO_EXTENSIONS = new Set(['mp3', 'm4a', 'wav', 'aac', 'ogg', 'oga', 'flac', 'opus']);
/** The extension of the file in the box (its path, which a rename in the Library does not change), in lower case. */
export const pathExtension = (path: string): string => {
  const name = path.split('/').pop() ?? '';
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
};
/** Images by kind; folders; the documents the host knows by name or as text; then video and audio by extension. */
export function uploadCategory(upload: Pick<UploadListing, 'kind' | 'path'>): UploadCategory {
  if (IMAGE_KINDS.includes(upload.kind)) return 'images';
  if (upload.kind === 'folder') return 'folders';
  if (DOCUMENT_KINDS.has(upload.kind)) return 'documents';
  const ext = pathExtension(upload.path);
  if (VIDEO_EXTENSIONS.has(ext)) return 'videos';
  if (AUDIO_EXTENSIONS.has(ext)) return 'audio';
  return 'other';
}

/** The uploads still in the Library (deleted ones stay listed for their message cards). */
export const liveUploads = (uploads: readonly UploadListing[]): UploadListing[] =>
  uploads.filter(upload => !upload.deletedAt);

/** The live uploads in one category, newest first. */
export function uploadsIn(uploads: readonly UploadListing[], category: UploadCategory): UploadListing[] {
  return liveUploads(uploads)
    .filter(upload => uploadCategory(upload) === category)
    .sort(newestUpload);
}

/** The uploads that are images, newest first. */
export const imageUploads = (uploads: readonly UploadListing[]): UploadListing[] => uploadsIn(uploads, 'images');

/** Live uploads whose name contains every word of the query (case-insensitive), newest first. */
export function filterUploads(uploads: readonly UploadListing[], query: string): UploadListing[] {
  const words = query.toLocaleLowerCase().split(/\s+/u).filter(Boolean);
  return liveUploads(uploads)
    .filter(upload => words.every(word => upload.name.toLocaleLowerCase().includes(word)))
    .sort(newestUpload);
}

/** The categories that hold at least one live upload: the Library's navigation lists only those (and Documents). */
export const uploadCategories = (uploads: readonly UploadListing[] | undefined): Set<UploadCategory> =>
  new Set(liveUploads(uploads ?? []).map(uploadCategory));

/** Whether the Library's navigation lists Media → Images: only once an image upload exists. */
export const hasImages = (uploads: readonly UploadListing[] | undefined): boolean =>
  uploadCategories(uploads).has('images');

/** One row or card of a Library list: an agent document or an upload. */
export interface LibraryEntry {
  key: string;
  name: string;
  /** What it is, as shown: "Document", "PDF", "TEX file", "Folder · 3 files". */
  type: string;
  /** Last changed (a document) or uploaded (an upload), as an ISO time. */
  at: string;
  size?: number;
  source: 'agent' | 'upload';
  doc?: DocListing;
  upload?: UploadListing;
}
export type EntrySort = 'modified' | 'name' | 'type' | 'size';
export type EntrySource = 'all' | 'agent' | 'upload';

const IMAGE_LABELS: Record<string, string> = { png: 'PNG', jpeg: 'JPEG', webp: 'WebP', gif: 'GIF' };
/** An upload's type as shown; a renamed file keeps the type of the file in the box. */
export function uploadTypeLabel(upload: Pick<UploadListing, 'kind' | 'path' | 'files' | 'members'>): string {
  if (IMAGE_LABELS[upload.kind]) return t('{type} image', { type: IMAGE_LABELS[upload.kind]! });
  const files = upload.files ?? upload.members?.length;
  return attachmentLabel(upload.path.split('/').pop() ?? '', upload.kind as FileKind, files);
}
export const docEntry = (doc: DocListing): LibraryEntry => ({
  key: `doc:${doc.docId}`,
  name: doc.title,
  type: t('Document'),
  at: doc.updatedAt,
  size: doc.size,
  source: 'agent',
  doc,
});
export const uploadEntry = (upload: UploadListing): LibraryEntry => ({
  key: `upload:${upload.path}`,
  name: upload.name,
  type: uploadTypeLabel(upload),
  at: upload.uploadedAt,
  ...(upload.size !== undefined ? { size: upload.size } : {}),
  source: 'upload',
  upload,
});

/** In the order picked: newest, A–Z by name, by type then name, or largest first. */
export function sortEntries(entries: readonly LibraryEntry[], by: EntrySort): LibraryEntry[] {
  const byName = (a: LibraryEntry, b: LibraryEntry) =>
    a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  const newest = (a: LibraryEntry, b: LibraryEntry) => b.at.localeCompare(a.at) || byName(a, b);
  const compare: Record<EntrySort, (a: LibraryEntry, b: LibraryEntry) => number> = {
    modified: newest,
    name: (a, b) => byName(a, b) || newest(a, b),
    type: (a, b) => a.type.localeCompare(b.type) || byName(a, b),
    size: (a, b) => (b.size ?? -1) - (a.size ?? -1) || byName(a, b),
  };
  return [...entries].sort(compare[by]);
}

/** A folder's files as a tree: each folder's subfolders first, then its files, both A–Z. */
export interface FolderNode {
  name: string;
  path: string;
  size?: number;
  children?: FolderNode[];
}
export function folderTree(members: readonly { path: string; size: number }[]): FolderNode[] {
  const root: FolderNode = { name: '', path: '', children: [] };
  for (const member of members) {
    const parts = member.path.split('/');
    let node = root;
    parts.forEach((part, index) => {
      const path = parts.slice(0, index + 1).join('/');
      if (index === parts.length - 1) {
        node.children!.push({ name: part, path, size: member.size });
        return;
      }
      let next = node.children!.find(child => child.children && child.name === part);
      if (!next) {
        next = { name: part, path, children: [] };
        node.children!.push(next);
      }
      node = next;
    });
  }
  const order = (nodes: FolderNode[]): FolderNode[] =>
    nodes
      .map(node => (node.children ? { ...node, children: order(node.children) } : node))
      .sort(
        (a, b) =>
          Number(!a.children) - Number(!b.children) ||
          a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }),
      );
  return order(root.children!);
}

/** The URL a /work file's bytes are served at (GET /api/work/file); the path is its only parameter, encoded once. */
export const workFileUrl = (path: string): string => `/api/work/file?path=${encodeURIComponent(path)}`;

/**
 * What changes when a message with images is sent or received in a conversation the page holds: the newest such user
 * message in each, with how many of its images the host has saved (their paths may arrive after it). The uploads
 * listing is asked for again when this changes.
 */
export function uploadsSignal(
  conversations: Readonly<Record<string, { readonly items: readonly ChatItem[] }>>,
): string {
  return Object.values(conversations)
    .map(chat => {
      const item = chat.items.findLast(entry => entry.kind === 'user' && !!entry.images?.length);
      if (item?.kind !== 'user') return '';
      return `${item.id}:${item.images?.filter(image => image.path).length ?? 0}`;
    })
    .filter(Boolean)
    .join('|');
}
