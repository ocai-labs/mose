// The host's one way to read a public web resource for the page (link previews and their pictures): HTTPS on port 443
// only, no credentials, no private, loopback, link-local or reserved addresses. The hostname is resolved here and every
// answer must be public (a mixed answer is refused); the socket then connects to that checked address while TLS still
// validates the hostname, so DNS cannot change between the check and the connection. Redirects (at most 3) are checked
// afresh the same way. Bodies are capped (decompressed size included), and at most 4 reads run at once.
import { lookup } from 'node:dns/promises';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import type { Transform } from 'node:stream';
import zlib from 'node:zlib';

/** A read the host refused or could not finish. Messages are English, worded for the page. */
export class PublicResourceError extends Error {
  readonly code: 'invalid_path' | 'forbidden' | 'too_large' | 'busy' | 'unavailable';
  constructor(code: PublicResourceError['code'], message: string) {
    super(message);
    this.code = code;
  }
}
const forbidden = () => new PublicResourceError('forbidden', 'Only public HTTPS resources can be read');
const blocked4 = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const)
  blocked4.addSubnet(address, prefix, 'ipv4');
const public6 = new BlockList();
public6.addSubnet('2000::', 3, 'ipv6');
const blocked6 = new BlockList();
for (const [address, prefix] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
] as const)
  blocked6.addSubnet(address, prefix, 'ipv6');

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  return family === 4
    ? !blocked4.check(address, 'ipv4')
    : family === 6 && public6.check(address, 'ipv6') && !blocked6.check(address, 'ipv6');
}

export function publicUrl(value: unknown): URL {
  let url: URL;
  if (typeof value !== 'string' || value.length > 4096) throw new PublicResourceError('invalid_path', 'Invalid link');
  try {
    url = new URL(value);
  } catch {
    throw new PublicResourceError('invalid_path', 'Invalid link');
  }
  const hostname = url.hostname
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .toLowerCase();
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    (url.port && url.port !== '443') ||
    !hostname ||
    hostname.includes('%') ||
    /(^|\.)(localhost|local|internal|test|invalid)$/.test(hostname) ||
    (isIP(hostname) && !isPublicAddress(hostname))
  )
    throw forbidden();
  url.hash = '';
  return url;
}

export interface PublicBytes {
  url: string;
  bytes: Buffer;
  contentType: string;
}
export interface PublicResponse {
  status: number;
  location?: string;
  contentType: string;
  bytes: Buffer;
}
type ResolvedAddress = { address: string; family: number };
export interface PublicFetchDependencies {
  resolve?: (hostname: string) => Promise<ResolvedAddress[]>;
  request?: (url: URL, address: ResolvedAddress, maximum: number, signal: AbortSignal) => Promise<PublicResponse>;
}

/** What the host says it is: its own name, never another crawler's or a browser's. */
export const PUBLIC_USER_AGENT = 'Mose/1.0 (link preview)';

/** A compressed body's decoder, undefined for identity, null for an encoding the host does not read. */
function bodyDecoder(header: string | string[] | undefined): Transform | undefined | null {
  const encoding = String(header ?? '')
    .trim()
    .toLowerCase();
  if (encoding === '' || encoding === 'identity') return undefined;
  if (encoding === 'gzip' || encoding === 'x-gzip') return zlib.createGunzip();
  if (encoding === 'deflate') return zlib.createInflate();
  if (encoding === 'br') return zlib.createBrotliDecompress();
  return null;
}

/**
 * HTTPS/TLS validates the original hostname; its socket uses only the already-checked address. gzip, deflate and br
 * bodies are decompressed as they arrive, and `maximum` caps both the bytes received and the bytes they decompress to,
 * so a small compressed body cannot expand past it.
 */
const requestPublic: NonNullable<PublicFetchDependencies['request']> = (url, address, maximum, signal) =>
  new Promise((resolve, reject) => {
    const request = https.request(
      url,
      {
        method: 'GET',
        signal,
        agent: false,
        family: address.family,
        lookup: (_hostname, _options, callback) => callback(null, address.address, address.family),
        headers: { accept: '*/*', 'accept-encoding': 'gzip, deflate, br', 'user-agent': PUBLIC_USER_AGENT },
      },
      response => {
        const status = response.statusCode ?? 0;
        if ([301, 302, 303, 307, 308].includes(status)) {
          response.resume();
          resolve({
            status,
            ...(response.headers.location ? { location: response.headers.location } : {}),
            contentType: '',
            bytes: Buffer.alloc(0),
          });
          response.destroy();
          return;
        }
        if (status !== 200) {
          response.destroy();
          reject(new PublicResourceError('unavailable', 'The public resource cannot be read right now'));
          return;
        }
        const decoder = bodyDecoder(response.headers['content-encoding']);
        if (decoder === null) {
          response.destroy();
          reject(new PublicResourceError('unavailable', 'This resource encoding is not supported'));
          return;
        }
        const announced = Number(response.headers['content-length']);
        if (Number.isFinite(announced) && announced > maximum) {
          response.destroy();
          reject(new PublicResourceError('too_large', 'The public resource is over the size limit'));
          return;
        }
        const fail = (error: unknown) => {
          reject(error);
          response.destroy();
          decoder?.destroy();
        };
        const tooLarge = () => fail(new PublicResourceError('too_large', 'The public resource is over the size limit'));
        const chunks: Buffer[] = [];
        let size = 0,
          received = 0;
        if (decoder) {
          response.on('data', (chunk: Buffer) => {
            received += chunk.length;
            if (received > maximum) tooLarge();
          });
          response.pipe(decoder);
          decoder.once('error', () =>
            fail(new PublicResourceError('unavailable', 'The public resource could not be decompressed')),
          );
        }
        const body = decoder ?? response;
        body.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > maximum) {
            tooLarge();
            return;
          }
          chunks.push(chunk);
        });
        response.once('error', fail);
        response.once('aborted', () =>
          fail(new PublicResourceError('unavailable', 'Reading the public resource was interrupted')),
        );
        body.once('end', () =>
          resolve({ status, contentType: response.headers['content-type'] ?? '', bytes: Buffer.concat(chunks, size) }),
        );
      },
    );
    request.once('error', reject);
    request.setTimeout(10_000, () =>
      request.destroy(new PublicResourceError('unavailable', 'Reading the public resource timed out')),
    );
    request.end();
  });

let activePublicReads = 0;
export async function readPublicResource(
  value: unknown,
  maximum: number,
  signal?: AbortSignal,
  deps: PublicFetchDependencies = {},
): Promise<PublicBytes> {
  if (activePublicReads >= 4)
    throw new PublicResourceError('busy', 'Too many public resource requests. Try again later');
  const timeout = AbortSignal.timeout(20_000);
  const abort = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let url = publicUrl(value);
  const resolveAddress = deps.resolve ?? (hostname => lookup(hostname, { all: true, verbatim: true }));
  const request = deps.request ?? requestPublic;
  activePublicReads++;
  try {
    for (let redirects = 0; redirects <= 3; redirects++) {
      abort.throwIfAborted();
      const hostname = url.hostname.replace(/^\[|\]$/g, '');
      const addresses = isIP(hostname)
        ? [{ address: hostname, family: isIP(hostname) }]
        : await new Promise<ResolvedAddress[]>((resolve, reject) => {
            const cancelled = () => reject(abort.reason);
            abort.addEventListener('abort', cancelled, { once: true });
            void resolveAddress(hostname)
              .then(resolve, reject)
              .finally(() => abort.removeEventListener('abort', cancelled));
          });
      abort.throwIfAborted();
      // Mixed public/private DNS answers are refused, instead of selecting a seemingly safe one.
      if (
        !addresses.length ||
        addresses.some(entry => !isPublicAddress(entry.address) || entry.family !== isIP(entry.address))
      )
        throw forbidden();
      const response = await request(url, addresses[0]!, maximum, abort);
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        if (!response.location || redirects === 3)
          throw new PublicResourceError('unavailable', 'The link redirects too many times');
        url = publicUrl(new URL(response.location, url).href);
        continue;
      }
      if (response.status !== 200 || response.bytes.length > maximum)
        throw new PublicResourceError(
          response.bytes.length > maximum ? 'too_large' : 'unavailable',
          'The public resource cannot be read',
        );
      return { url: url.href, bytes: response.bytes, contentType: response.contentType };
    }
  } catch (error) {
    if (error instanceof PublicResourceError) throw error;
    throw new PublicResourceError('unavailable', 'The public resource cannot be read right now');
  } finally {
    activePublicReads--;
  }
  throw new PublicResourceError('unavailable', 'The public resource cannot be read right now');
}
