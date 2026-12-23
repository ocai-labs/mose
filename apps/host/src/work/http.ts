// GET and HEAD /api/work/file?path=<path, URL-encoded once>: a /work file's bytes for the page (the Library's images,
// an upload opened in a new tab). The caller (server/http.ts) has already checked the session; the path is checked
// like any other (paths.ts) and read through the box's file service. A file under /work may come from the agent or a
// web page, so it is untrusted: only images, audio and video are shown inline (by their sniffed bytes, under a CSP
// sandbox); everything else is a download served as application/octet-stream, so it never runs as a page on the host's
// origin. That includes PDF: Chromium's viewer does not render under a sandbox, and a PDF can carry script and forms;
// the page previews PDFs from their bytes (asset.get), not from here.
import type http from 'node:http';
import { posix } from 'node:path';
import { assetType } from './assets.ts';
import { WorkFileError, type WorkFileErrorCode, type WorkFiles } from './files.ts';
import { UPLOADS_DIR, workPath } from './paths.ts';

export const WORK_FILE_ROUTE = '/api/work/file';

const STATUSES: Record<WorkFileErrorCode, number> = {
  not_found: 404,
  invalid_path: 400,
  invalid_request: 400,
  forbidden: 403,
  too_large: 413,
  busy: 503,
  conflict: 503,
  exists: 503,
  unavailable: 503,
};
const SANDBOX = "sandbox; default-src 'none'; style-src 'unsafe-inline'";

function fail(res: http.ServerResponse, status: number, code: string, renew: string | undefined, extra = {}) {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, {
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-type': 'application/json; charset=utf-8',
    ...extra,
    ...(renew ? { 'set-cookie': [renew] } : {}),
  });
  res.end(JSON.stringify({ error: code }));
}

/** The one `path` parameter, decoded once; undefined when it is missing or repeated. */
function pathParameter(url: string | undefined): string | undefined {
  const values = new URL(url ?? '/', 'http://host').searchParams.getAll('path');
  return values.length === 1 ? values[0] : undefined;
}

/** `Content-Disposition` with an ASCII fallback and an RFC 5987 name; control characters and quotes cannot get out. */
export function contentDisposition(disposition: 'inline' | 'attachment', path: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strips C0 control characters and DEL from the file name
  const clean = posix.basename(path).replace(/[\u0000-\u001f\u007f]/g, '');
  const ascii = clean.replace(/[^\x20-\x7e]|["\\%;]/g, '_') || 'file';
  const encoded = encodeURIComponent(clean).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/** Whether `If-None-Match` names this version: a strong or weak form, a list, or `*`. */
function matches(header: string | undefined, etag: string): boolean {
  if (header === undefined) return false;
  const tags = header.split(',').map(tag => tag.trim());
  return tags.includes('*') || tags.some(tag => tag.replace(/^W\//, '') === etag);
}

const inlineType = (mime: string) => /^(image|audio|video)\//.test(mime);

/** Answers a signed-in request for /api/work/file. renew: the session cookie's renewal, if it was extended just now. */
export async function serveWorkFile(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  renew: string | undefined,
  files: Pick<WorkFiles, 'read'> | undefined,
): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD')
    return fail(res, 405, 'method_not_allowed', renew, { allow: 'GET, HEAD' });
  if (!files) return fail(res, 503, 'unavailable', renew);
  let path: string;
  try {
    path = workPath(pathParameter(req.url));
  } catch {
    return fail(res, 400, 'invalid_path', renew);
  }
  // The page went away: the read is abandoned.
  const gone = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) gone.abort();
  });
  try {
    const file = await files.read(path, gone.signal);
    if (gone.signal.aborted || res.destroyed) return;
    const type = assetType(path, file.bytes);
    const inline = inlineType(type.mime);
    const mime = inline ? type.mime : 'application/octet-stream';
    const etag = `"${file.version}"`;
    const headers: Record<string, string | number | string[]> = {
      'content-type': mime,
      'content-disposition': contentDisposition(inline ? 'inline' : 'attachment', path),
      'x-content-type-options': 'nosniff',
      'cross-origin-resource-policy': 'same-origin',
      'referrer-policy': 'no-referrer',
      etag,
      // An upload never changes in place; any other file may.
      'cache-control': path.startsWith(`${UPLOADS_DIR}/`)
        ? 'private, max-age=31536000, immutable'
        : 'private, no-cache',
      ...(inline ? { 'content-security-policy': SANDBOX } : {}),
      ...(renew ? { 'set-cookie': [renew] } : {}),
    };
    if (matches(req.headers['if-none-match'], etag)) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    res.writeHead(200, { ...headers, 'content-length': file.bytes.length });
    res.end(req.method === 'HEAD' ? undefined : file.bytes);
  } catch (error) {
    if (gone.signal.aborted) return;
    const code = error instanceof WorkFileError ? error.code : 'unavailable';
    fail(res, STATUSES[code], code, renew, code === 'busy' ? { 'retry-after': '1' } : {});
  }
}
