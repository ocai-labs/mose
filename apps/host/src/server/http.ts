// The host's one listener: /api/auth/* (auth-http.ts), link cards' pictures under /api/link/ (links/http.ts, signed in
// only), /work files' bytes at /api/work/file (work/http.ts, signed in only), the page (static.ts), and three
// WebSockets that need a session: /ws (pages.ts), /vnc (vnc.ts) and /voice (voice.ts). Requests must name this machine
// (Host), and browsers' WebSocket upgrades must come from the page's own origin; one without an Origin (the iOS app)
// must sign in with a Bearer token. The public address (public-url.ts), while there is one, is a name of this machine
// too; a socket opened through it closes when that address changes or goes (it may now lead elsewhere, or nowhere).
import http from 'node:http';
import type { Duplex } from 'node:stream';
import { STT_MAX_FRAME_BYTES } from '@mose/protocol';
import { LINK_IMAGE_ROUTE, nameLinkImage, serveLinkImage } from '../links/http.ts';
import type { LinkImages } from '../links/images.ts';
import type { WorkFiles } from '../work/files.ts';
import { serveWorkFile, WORK_FILE_ROUTE } from '../work/http.ts';
import type { Accounts } from './accounts.ts';
import { authenticateRequest, handleApi, isPublicHost, originOk, type SessionVia, sameOrigin } from './auth-http.ts';
import { LoginBackoff } from './login-backoff.ts';
import { MAX_CLIENT_MESSAGE, type Pages } from './pages.ts';
import type { PublicAccess, PublicAccessSource } from './public-url.ts';
import { localHost, requestPath, serveStatic } from './static.ts';
import { MAX_VNC_MESSAGE, type VncBridge } from './vnc.ts';
import type { VoiceBridge } from './voice.ts';
import { acceptUpgrade, WebSocketConnection } from './websocket.ts';

export interface HttpOptions {
  accounts: Accounts;
  pages: Pages;
  vnc: VncBridge;
  /** Dictation's audio (/voice); without it /voice is not found. */
  voice?: VoiceBridge;
  webDist: string;
  /** Link cards' pictures; the host's shared instance by default. */
  linkImages?: LinkImages;
  /** The box's work volume, for /api/work/file; without it that answers 503. */
  workFiles?: Pick<WorkFiles, 'read'>;
  log(line: string): void;
  /** Host header check (tests use their own). */
  hostOk?(host: string | undefined): boolean;
  /** In Docker: the computer's address the port is published on (auth-http.ts setupAllowed, clientAddress). */
  publishedOn?: string;
  /** The page's public HTTPS address (public-url.ts), read per request; without it there is none. */
  publicAccess?: Pick<PublicAccessSource, 'current' | 'onChange'>;
}

/**
 * Browsers always send Origin on a WebSocket; it must be the page's own (a cross-site page would carry the cookie
 * otherwise only if SameSite let it, but refuse it here as well). No Origin: not a browser, so an app, which signs in
 * with its Bearer token (a browser cannot set that header on a WebSocket).
 */
export function socketOriginOk(req: http.IncomingMessage, via: SessionVia, publicAccess?: PublicAccess): boolean {
  const { origin, host } = req.headers;
  if (origin === undefined) return via === 'bearer';
  return origin === `http://${host}` || origin === `https://${host}` || originOk(req, origin, publicAccess);
}

export function createHostServer(options: HttpOptions): http.Server {
  const { accounts, pages, vnc, voice } = options;
  const publicNow = () => options.publicAccess?.current();
  const ownHost = options.hostOk ?? localHost;
  const hostOk = (host: string | undefined) => ownHost(host) || isPublicHost(host, publicNow());
  const api = {
    accounts,
    publicAccess: publicNow,
    ...(options.publishedOn ? { publishedOn: options.publishedOn } : {}),
    backoff: new LoginBackoff(),
    log: options.log,
    signedOut: (sessionId: string) => {
      pages.closeSession(sessionId);
      vnc.closeSession(sessionId);
      voice?.closeSession(sessionId);
    },
  };

  const server = http.createServer((req, res) => {
    if (!hostOk(req.headers.host)) {
      res.writeHead(403);
      res.end();
      return;
    }
    const pathname = requestPath(req.url);
    if (pathname === undefined) {
      res.writeHead(400);
      res.end();
      return;
    }
    if (pathname.startsWith('/api/link/') || pathname === WORK_FILE_ROUTE) {
      const signed = authenticateRequest(accounts, req, publicNow());
      if (!signed) {
        res.writeHead(401, { 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Sign in first.' }));
        return;
      }
      if (pathname === WORK_FILE_ROUTE) void serveWorkFile(req, res, signed.renew, options.workFiles);
      else if (pathname === LINK_IMAGE_ROUTE)
        void nameLinkImage(req, res, signed.renew, sameOrigin(req, publicNow()), options.linkImages);
      else void serveLinkImage(req, res, pathname, signed.renew, options.linkImages);
      return;
    }
    if (pathname.startsWith('/api/')) {
      void handleApi(api, req, res, pathname);
      return;
    }
    serveStatic(options.webDist, req, res, pathname, publicNow()?.host);
  });

  /** The WebSockets by path, each attached to its handler once signed in. */
  const sockets = new Map<string, (socket: Duplex, sessionId: string) => void>([
    ['/ws', (socket, sessionId) => pages.attach(new WebSocketConnection(socket, MAX_CLIENT_MESSAGE), sessionId)],
    [
      '/vnc',
      (socket, sessionId) => vnc.attach(new WebSocketConnection(socket, MAX_VNC_MESSAGE, { binary: true }), sessionId),
    ],
  ]);
  if (voice)
    sockets.set('/voice', (socket, sessionId) =>
      voice.attach(new WebSocketConnection(socket, STT_MAX_FRAME_BYTES, { binary: true }), sessionId),
    );

  // Sockets opened through the public address, by the public host they named.
  const viaPublic = new Map<Duplex, string>();
  const trackPublic = (req: http.IncomingMessage, socket: Duplex, pub: PublicAccess | undefined) => {
    if (!pub || !(isPublicHost(req.headers.host, pub) || req.headers.origin === pub.origin)) return;
    viaPublic.set(socket, pub.host);
    socket.once('close', () => viaPublic.delete(socket));
  };
  server.on('upgrade', (req, socket) => {
    const reject = (status: string) => {
      socket.end(`HTTP/1.1 ${status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };
    socket.on('error', () => socket.destroy());
    const pathname = requestPath(req.url);
    if (!hostOk(req.headers.host)) return reject('403 Forbidden');
    const attach = pathname === undefined ? undefined : sockets.get(pathname);
    if (!attach) return reject('404 Not Found');
    const pub = publicNow();
    const signed = authenticateRequest(accounts, req, pub);
    if (!signed) return reject('401 Unauthorized');
    if (!socketOriginOk(req, signed.via, pub)) return reject('403 Forbidden');
    if (!acceptUpgrade(req, socket)) return;
    trackPublic(req, socket, pub);
    attach(socket, signed.session.sessionId);
  });

  const unsubscribe = options.publicAccess?.onChange(access => {
    for (const [socket, host] of viaPublic) if (host !== access?.host) socket.destroy();
  });
  server.once('close', () => unsubscribe?.());

  return server;
}
