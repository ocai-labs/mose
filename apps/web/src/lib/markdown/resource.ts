// Workspace files named in Markdown, decks and pages: where a reference points, and a file's bytes as a download.
import type { WorkspaceAsset } from '@mose/protocol';
import { assetBytes } from '@/lib/preview/file-preview-data.ts';

/** The workspace's folder; every file a link, picture or page dependency may name lies inside it. */
export const WORKSPACE_ROOT = '/work/';

/** True for references that point outside the workspace (web, mail, in-page anchors, inline data). */
export function isExternalReference(value: string): boolean {
  return /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(value);
}

/** The folder a path is in, with its trailing slash: '/work/files/a.md' → '/work/files/'; a folder ('/work/') stays. */
export function folderOf(path: string): string {
  return path.slice(0, path.lastIndexOf('/') + 1);
}

/**
 * The workspace file a reference names (a Markdown link or picture, a deck's picture, a page's stylesheet), or
 * undefined. The reference (less any query or fragment) is decoded first, so `%2e%2e` or `%2f` cannot hide a step
 * up, then resolved against the folder of `basePath` (the workspace root when none is known) and normalized. The result
 * must lie inside `floor`, a folder ending in '/' (the workspace by default). Web, mail and other links with a scheme,
 * backslashes and control characters are refused.
 */
export function workspaceReference(
  reference: string,
  basePath: string = WORKSPACE_ROOT,
  floor: string = WORKSPACE_ROOT,
): string | undefined {
  const value = reference.trim();
  if (!value || isExternalReference(value)) return undefined;
  let decoded: string;
  try {
    decoded = decodeURIComponent(value.replace(/[?#][\s\S]*$/, ''));
  } catch {
    return undefined;
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters never belong in a workspace path
  if (!decoded || /[\\\u0000-\u001f\u007f]/.test(decoded)) return undefined;
  const path = normalized(decoded.startsWith('/') ? decoded : folderOf(basePath) + decoded);
  return path?.startsWith(floor) && path.length > floor.length ? path : undefined;
}

/** `path` with its `.` and `..` steps taken, as an absolute path; undefined when `..` climbs above the root. */
function normalized(path: string): string | undefined {
  const parts: string[] = [];
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue;
    if (part !== '..') parts.push(part);
    else if (!parts.pop()) return undefined;
  }
  return `/${parts.join('/')}`;
}

export function markdownAssetBlob(asset: WorkspaceAsset): Blob {
  return new Blob([assetBytes(asset.data)], { type: asset.mime || 'application/octet-stream' });
}

export function downloadMarkdownAsset(asset: WorkspaceAsset): void {
  const url = URL.createObjectURL(markdownAssetBlob(asset));
  const link = document.createElement('a');
  link.href = url;
  link.download = asset.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
