// The page: the Vite build of apps/web, served read-only with a strict CSP. A path that is not a file is the app
// itself (index.html), so the page's own routes load.
import { readFileSync, statSync } from 'node:fs';
import type http from 'node:http';
import { resolve, sep } from 'node:path';

const CONTENT_TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  ico: 'image/x-icon',
  webp: 'image/webp',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
};

/** Only names of this machine (any port), against DNS rebinding: a page on another site cannot reach the host by name. */
export function localHost(host: string | undefined): boolean {
  if (!host) return false;
  return /^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/i.test(host);
}

/** The request's path, or undefined when its target is not a valid URL. */
export function requestPath(url: string | undefined): string | undefined {
  try {
    return new URL(url ?? '/', 'http://x').pathname;
  } catch {
    return undefined;
  }
}

/** A path to a file inside root; anything else (traversal, folders, unknown types) is undefined. */
export function staticFile(pathname: string, root: string): string | undefined {
  root = resolve(root);
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return undefined;
  }
  const file = resolve(root, `.${decoded === '/' ? '/index.html' : decoded}`);
  if (!file.startsWith(root + sep) || !CONTENT_TYPES[file.split('.').pop()!.toLowerCase()]) return undefined;
  try {
    return statSync(file).isFile() ? file : undefined;
  } catch {
    return undefined;
  }
}

/** The page's CSP; publicHost: the public address's host (public-url.ts), which the page may also connect back to. */
export function contentSecurityPolicy(pathname: string, host: string | undefined, publicHost?: string): string {
  // The Mermaid renderer runs in an opaque sandbox with no network; it needs inline SVG styles.
  if (pathname === '/mermaid-frame.html')
    return "sandbox allow-scripts; default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src data:; font-src 'none'; connect-src 'none'; frame-src 'none'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'";
  // A workspace HTML page's preview (components/artifact-frame.tsx): the static frame runs no script; the interactive
  // one runs the page's own inlined scripts in an opaque sandbox with no network.
  if (pathname === '/artifact-frame.html')
    return "sandbox allow-same-origin; default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src blob: data:; font-src data:; media-src blob: data:; frame-src 'none'; connect-src 'none'; form-action 'none'; frame-ancestors 'self'; base-uri 'none'";
  if (pathname === '/artifact-interactive.html')
    return "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src blob: data:; media-src blob: data:; font-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'; frame-ancestors 'self'; base-uri 'none'";
  return `default-src 'none'; script-src 'self'; worker-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data: https:; media-src blob: data:; font-src 'self'; connect-src 'self' ws://${host} wss://${host}${publicHost && publicHost !== host?.toLowerCase() ? ` wss://${publicHost}` : ''}; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;
}

/** Serves GET/HEAD requests from root, the SPA's index.html for unknown non-asset paths. */
export function serveStatic(
  root: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pathname: string,
  publicHost?: string,
) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD' });
    res.end();
    return;
  }
  const page = !pathname.startsWith('/assets/') && !/\.[a-z0-9]+$/i.test(pathname);
  const file = staticFile(pathname, root) ?? (page ? staticFile('/', root) : undefined);
  if (!file) {
    const unbuilt = page;
    res.writeHead(unbuilt ? 503 : 404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(unbuilt ? 'The web app has not been built. Run pnpm --filter @mose/web build\n' : undefined);
    return;
  }
  const hashed = pathname.startsWith('/assets/');
  res.writeHead(200, {
    'content-type': CONTENT_TYPES[file.split('.').pop()!.toLowerCase()] ?? 'application/octet-stream',
    'cache-control': hashed ? 'public, max-age=31536000, immutable' : 'no-store',
    'content-security-policy': contentSecurityPolicy(pathname, req.headers.host, publicHost),
    // The opaque-origin Mermaid sandbox loads its modules anonymously.
    ...(hashed && file.endsWith('.js') && req.headers.origin === 'null'
      ? { 'access-control-allow-origin': 'null' }
      : {}),
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  res.end(req.method === 'HEAD' ? undefined : readFileSync(file));
}
