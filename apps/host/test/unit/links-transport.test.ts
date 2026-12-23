// The public reader's HTTPS transport (links/public-fetch.ts): DNS pinned to the checked address, no credentials, and
// body limits that hold after decompression.
import { EventEmitter } from 'node:events';
import type { IncomingMessage } from 'node:http';
import https from 'node:https';
import { PassThrough } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';
import { readPublicResource } from '../../src/links/public-fetch.ts';

afterEach(() => vi.restoreAllMocks());

function transport(payload: Buffer, headers: Record<string, string> = {}) {
  let options: https.RequestOptions | undefined;
  vi.spyOn(https, 'request').mockImplementation(((
    _url: URL,
    supplied: https.RequestOptions,
    response: (value: IncomingMessage) => void,
  ) => {
    options = supplied;
    const body = Object.assign(new PassThrough(), {
      statusCode: 200,
      headers: { 'content-type': 'image/png', ...headers },
    });
    const request = Object.assign(new EventEmitter(), {
      setTimeout: vi.fn(),
      end: () => {
        response(body as unknown as IncomingMessage);
        queueMicrotask(() => body.end(payload));
      },
      destroy: (error?: Error) => {
        if (error) request.emit('error', error);
      },
    });
    return request;
  }) as unknown as typeof https.request);
  return () => options!;
}

it('the HTTPS transport pins DNS and sends no cookies, authorization or referer', async () => {
  const options = transport(Buffer.from('safe'));
  await readPublicResource('https://example.com/image', 100, undefined, {
    resolve: async () => [{ address: '1.1.1.1', family: 4 }],
  });
  expect(options().agent).toBe(false);
  expect(options().family).toBe(4);
  expect(options().headers).toEqual({
    accept: '*/*',
    'accept-encoding': 'gzip, deflate, br',
    'user-agent': 'Mose/1.0 (link preview)',
  });
  const lookup = options().lookup as (
    hostname: string,
    options: object,
    callback: (error: unknown, address: string, family: number) => void,
  ) => void;
  const callback = vi.fn();
  lookup('example.com', {}, callback);
  expect(callback).toHaveBeenCalledWith(null, '1.1.1.1', 4);
});

it('the HTTPS transport stops chunked bodies at the byte limit', async () => {
  transport(Buffer.from('oversized'));
  await expect(
    readPublicResource('https://example.com/image', 4, undefined, {
      resolve: async () => [{ address: '1.1.1.1', family: 4 }],
    }),
  ).rejects.toMatchObject({ code: 'too_large' });
});

it('the HTTPS transport decompresses gzip and caps the decompressed size, not just the bytes received', async () => {
  const resolve = async () => [{ address: '1.1.1.1', family: 4 }];
  transport(gzipSync(Buffer.from('hello')), { 'content-encoding': 'gzip' });
  expect((await readPublicResource('https://example.com/page', 100, undefined, { resolve })).bytes.toString()).toBe(
    'hello',
  );
  vi.restoreAllMocks();
  // 1 MB of zeros compresses to about 1 KB: well under the limit received, far over it decompressed.
  const bomb = gzipSync(Buffer.alloc(1024 * 1024));
  expect(bomb.length).toBeLessThan(4096);
  transport(bomb, { 'content-encoding': 'gzip' });
  await expect(readPublicResource('https://example.com/page', 64 * 1024, undefined, { resolve })).rejects.toMatchObject(
    { code: 'too_large' },
  );
});

it('the HTTPS transport refuses an encoding it does not read', async () => {
  transport(Buffer.from('zstd bytes'), { 'content-encoding': 'zstd' });
  await expect(
    readPublicResource('https://example.com/image', 100, undefined, {
      resolve: async () => [{ address: '1.1.1.1', family: 4 }],
    }),
  ).rejects.toMatchObject({ code: 'unavailable' });
});
