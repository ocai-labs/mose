// GET and HEAD /api/link/image/<id> and /api/link/icon/<id>: a link card's picture and its site's icon, as WebP the
// host made from a URL a link preview named (images.ts). The caller (server/http.ts) has already checked the session.
// 404: an id no preview named; 502: the site's picture could not be fetched or was refused; 503 with Retry-After: too
// many at once.
import type http from 'node:http';
import { LinkImageError, type LinkImageKind, type LinkImages, linkImages } from './images.ts';

const PATH = /^\/api\/link\/(image|icon)\/([A-Za-z0-9_-]{32})$/;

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

/** Answers a signed-in request under /api/link/. renew: the session cookie's renewal, if it was extended just now. */
export async function serveLinkImage(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pathname: string,
  renew: string | undefined,
  images: LinkImages = linkImages,
): Promise<void> {
  const match = PATH.exec(pathname);
  if (!match) return fail(res, 404, 'not_found', renew);
  if (req.method !== 'GET' && req.method !== 'HEAD')
    return fail(res, 405, 'method_not_allowed', renew, { allow: 'GET, HEAD' });
  let bytes: Buffer;
  try {
    bytes = await images.read(match[1] as LinkImageKind, match[2]!);
  } catch (error) {
    const code = error instanceof LinkImageError ? error.code : 'unavailable';
    if (code === 'not_found') fail(res, 404, code, renew);
    else if (code === 'busy') fail(res, 503, code, renew, { 'retry-after': '2' });
    else fail(res, 502, code, renew);
    return;
  }
  if (res.destroyed) return;
  res.writeHead(200, {
    'content-type': 'image/webp',
    'content-length': bytes.length,
    'cache-control': 'private, max-age=86400',
    'x-content-type-options': 'nosniff',
    'cross-origin-resource-policy': 'same-origin',
    'content-security-policy': "sandbox; default-src 'none'",
    'referrer-policy': 'no-referrer',
    ...(renew ? { 'set-cookie': [renew] } : {}),
  });
  res.end(req.method === 'HEAD' ? undefined : bytes);
}
