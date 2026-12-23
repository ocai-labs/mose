import { describe, expect, it } from 'vitest';
import { encodeFrame, FrameReader, MAX_FILE_BYTES, MAX_HEADER_BYTES, workParts } from '../../docker/files.mjs';

const lengthPrefix = (size: number) => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(size);
  return bytes;
};

describe('file service framing', () => {
  it('round-trips a header alone and a header with a body', () => {
    const reader = new FrameReader();
    const body = Buffer.from([0, 1, 2, 255, 10, 13]);
    const frames = reader.push(
      Buffer.concat([encodeFrame({ id: 1, op: 'stat', path: '/work/a' }), encodeFrame({ id: 2, op: 'write' }, body)]),
    );
    expect(frames).toHaveLength(2);
    expect(frames[0]).toEqual({ header: { id: 1, op: 'stat', path: '/work/a' }, body: Buffer.alloc(0) });
    expect(frames[1]!.header).toEqual({ id: 2, op: 'write', body: body.length });
    expect(frames[1]!.body.equals(body)).toBe(true);
  });
  it('gives the same frames when the bytes arrive one at a time', () => {
    const reader = new FrameReader();
    const body = Buffer.from('raw bytes, not base64 é中');
    const stream = Buffer.concat([encodeFrame({ id: 7 }, body), encodeFrame({ id: 8 }), encodeFrame({ id: 9 }, body)]);
    const frames = [...stream].flatMap(byte => reader.push(Buffer.from([byte])));
    expect(frames.map(frame => frame.header.id)).toEqual([7, 8, 9]);
    expect(frames[0]!.body.equals(body)).toBe(true);
    expect(frames[1]!.body).toHaveLength(0);
    expect(frames[2]!.body.equals(body)).toBe(true);
  });
  it('keeps an empty body distinct from no body', () => {
    const [frame] = new FrameReader().push(encodeFrame({ id: 1 }, Buffer.alloc(0)));
    expect(frame!.header).toEqual({ id: 1, body: 0 });
  });
  it('carries a body of the largest file size', () => {
    const body = Buffer.alloc(MAX_FILE_BYTES, 7);
    const encoded = encodeFrame({ id: 1 }, body);
    const reader = new FrameReader();
    const frames = [];
    for (let offset = 0; offset < encoded.length; offset += 65536)
      frames.push(...reader.push(encoded.subarray(offset, offset + 65536)));
    expect(frames).toHaveLength(1);
    expect(frames[0]!.body.equals(body)).toBe(true);
  });
  it.each([
    ['a zero header length', lengthPrefix(0)],
    ['a header length over the limit', lengthPrefix(MAX_HEADER_BYTES + 1)],
    ['a header that is not JSON', Buffer.concat([lengthPrefix(3), Buffer.from('{{{')])],
    ['a header that is not an object', Buffer.concat([lengthPrefix(2), Buffer.from('[]')])],
    ['a body over the limit', encodeFrame({ id: 1, body: MAX_FILE_BYTES + 1 })],
    ['a negative body length', encodeFrame({ id: 1, body: -1 })],
    ['a body length that is not a number', encodeFrame({ id: 1, body: '4' })],
  ])('throws on %s', (_name, bytes) => {
    expect(() => new FrameReader().push(bytes)).toThrow();
  });
  it('refuses to encode a header over the limit', () => {
    expect(() => encodeFrame({ path: 'x'.repeat(MAX_HEADER_BYTES) })).toThrow();
  });
});

describe('work paths', () => {
  it.each([
    ['/work/a.txt', ['a.txt']],
    ['/work/uploads/2026-11-30/ab12-photo.png', ['uploads', '2026-11-30', 'ab12-photo.png']],
    ['/work/documents/中文 title.md', ['documents', '中文 title.md']],
    ['/work/...', ['...']],
  ])('accepts %s', (path, parts) => {
    expect(workParts(path)).toEqual(parts);
  });
  it.each([
    undefined,
    7,
    '',
    '/work',
    '/work/',
    'work/a',
    '/workspace/a',
    '/etc/passwd',
    '/work/../etc/passwd',
    '/work/a/../b',
    '/work/a/./b',
    '/work//a',
    '/work/a/',
    '/work/a\\b',
    '/work/a\nb',
    '/work/a\u0000b',
    '/work/a\u007fb',
    `/work/${'n'.repeat(256)}`,
    `/work/${Array.from({ length: 65 }, () => 'd').join('/')}`,
    `/work/${Array.from({ length: 30 }, () => 'd'.repeat(200)).join('/')}`,
  ])('rejects %j', path => {
    expect(workParts(path)).toBeUndefined();
  });
});
