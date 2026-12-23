// /work confinement: what workPath takes and refuses (traversal, encoded dots and separators, backslashes, case,
// absolute paths elsewhere), and the box's file-service client: a refused path never reaches the box, and the
// service's own refusals (a symbolic link: `forbidden`) come back as they are.
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { encodeFrame, type FrameHeader, FrameReader } from '@mose/stack/files';
import { describe, expect, it } from 'vitest';
import { Assets } from '../../src/work/assets.ts';
import { BoxWorkFiles, WorkFileError } from '../../src/work/files.ts';
import { childPath, uploadPath, WorkPathError, workPath } from '../../src/work/paths.ts';
import { MemoryWorkFiles } from './helpers/memory-work-files.ts';

const ESCAPES = [
  '/work/../etc/passwd',
  '/work/a/../../etc/passwd',
  '/work/..',
  '/work/./a',
  '/work//a',
  '/work/a/',
  '/work',
  '/work/',
  '/work/%2e%2e/etc/passwd',
  '/work/%2E%2E/etc/passwd',
  '/work/a%2f..%2f..%2fetc',
  '/work/a%2F..%2Fetc',
  '/work/a%5c..%5cetc',
  '/work/a%00.png',
  '/work/a\\..\\..\\etc',
  '/work/a\nb',
  '/Work/a.png',
  '/WORK/a.png',
  '/etc/passwd',
  '/workspace/a.png',
  '/work-other/a.png',
  'work/a.png',
  'a.png',
  '../work/a.png',
  'C:\\work\\a.png',
  'file:///work/a.png',
  '//work/a.png',
  '',
  `/work/${'a'.repeat(256)}`,
  `/work/${'a/'.repeat(64)}b`,
];

describe('workPath', () => {
  it.each([
    '/work/a.png',
    '/work/uploads/2026-12-07/ab12cd34-plan.pdf',
    '/work/documents/Trip to Kyoto.md',
    '/work/files/100%.png',
    '/work/files/café 🐱.png',
    '/work/files/a..b.txt',
    '/work/.hidden',
    '/work/Uploads/x',
  ])('takes %s as it is', path => {
    expect(workPath(path)).toBe(path);
  });

  it.each(ESCAPES)('refuses %j', path => {
    expect(() => workPath(path)).toThrow(WorkPathError);
  });

  it('refuses what is not a string', () => {
    for (const value of [undefined, null, 42, ['/work/a'], { path: '/work/a' }])
      expect(() => workPath(value)).toThrow(WorkPathError);
  });

  it('keeps uploads to /work/uploads exactly, case included', () => {
    expect(uploadPath('/work/uploads/2026-12-07/a.pdf')).toBe('/work/uploads/2026-12-07/a.pdf');
    expect(uploadPath('/work/Uploads/2026-12-07/a.pdf')).toBeUndefined();
    expect(uploadPath('/work/uploads-old/a.pdf')).toBeUndefined();
    expect(uploadPath('/work/uploads/../documents/a.md')).toBeUndefined();
    expect(uploadPath('/work/uploads')).toBeUndefined();
  });

  it('lets a folder file climb nowhere', () => {
    expect(childPath('/work/uploads/d/f', 'sections/intro.tex')).toBe('/work/uploads/d/f/sections/intro.tex');
    for (const relative of ['../x', 'a/../../x', 'a/%2e%2e/x', 'a\\x', '', 'a//b'])
      expect(() => childPath('/work/uploads/d/f', relative)).toThrow(WorkPathError);
  });
});

/** A child process speaking the file service's frames, answered by `answer` (in-process: no Docker). */
function fakeService(answer: (header: FrameHeader, body: Buffer) => [FrameHeader, Buffer?]) {
  const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const reader = new FrameReader();
  const requests: FrameHeader[] = [];
  stdin.on('data', (chunk: Buffer) => {
    for (const frame of reader.push(chunk)) {
      requests.push(frame.header);
      const [header, body] = answer(frame.header, frame.body);
      stdout.write(encodeFrame({ id: frame.header.id, ...header }, body));
    }
  });
  Object.assign(child, { stdin, stdout, stderr: new PassThrough(), kill: () => child.emit('exit', null) });
  queueMicrotask(() => stdout.write(encodeFrame({ ready: 1 })));
  return { child: child as unknown as ChildProcessWithoutNullStreams, requests };
}

describe('the file-service client', () => {
  it('refuses a path outside /work before anything is started or sent', async () => {
    let spawned = 0;
    const files = new BoxWorkFiles({
      spawn: () => {
        spawned++;
        return fakeService(() => [{ ok: true }]).child;
      },
    });
    for (const path of ESCAPES) {
      await expect(files.read(path)).rejects.toMatchObject({ code: 'invalid_path' });
      await expect(files.write(path, Buffer.from('x'))).rejects.toMatchObject({ code: 'invalid_path' });
      await expect(files.remove(path)).rejects.toMatchObject({ code: 'invalid_path' });
    }
    expect(spawned).toBe(0);
    await files.close();
  });

  it('round-trips bytes through the service, and passes its refusals on (a link: forbidden)', async () => {
    const store = new Map<string, Buffer>();
    const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
    const service = fakeService((header, body) => {
      const path = header.path as string;
      if (path.startsWith('/work/link')) return [{ ok: false, code: 'forbidden' }];
      if (header.op === 'write') {
        store.set(path, Buffer.from(body));
        return [{ ok: true, size: body.length, mtimeMs: 1, version: sha(body) }];
      }
      const bytes = store.get(path);
      if (!bytes) return [{ ok: false, code: 'not_found' }];
      return [{ ok: true, size: bytes.length, mtimeMs: 1, version: sha(bytes) }, bytes];
    });
    const files = new BoxWorkFiles({ spawn: () => service.child });
    await files.write('/work/a.txt', Buffer.from('hello'));
    const read = await files.read('/work/a.txt');
    expect(read.bytes.toString()).toBe('hello');
    expect(read.version).toBe(sha(Buffer.from('hello')));
    await expect(files.read('/work/link/secret')).rejects.toMatchObject({ code: 'forbidden' });
    await expect(files.read('/work/missing')).rejects.toBeInstanceOf(WorkFileError);
    expect(await files.stat('/work/missing')).toBeUndefined();
    expect(service.requests.map(request => `${request.op} ${request.path}`)).toEqual([
      'write /work/a.txt',
      'read /work/a.txt',
      'read /work/link/secret',
      'read /work/missing',
      'stat /work/missing',
    ]);
    await files.close();
  });

  it('does not believe an answer that breaks the protocol: the channel is replaced', async () => {
    let spawned = 0;
    const files = new BoxWorkFiles({
      restartDelayMs: 60_000,
      spawn: () => {
        spawned++;
        // A read answered with more bytes than its size says.
        return fakeService(() => [{ ok: true, size: 1, mtimeMs: 1, version: 'a'.repeat(64) }, Buffer.from('ab')]).child;
      },
    });
    await expect(files.read('/work/a.txt')).rejects.toMatchObject({ code: 'unavailable' });
    expect(spawned).toBeGreaterThanOrEqual(1);
    await files.close();
  });
});

describe('a symbolic link in /work', () => {
  it('is refused for every read and write that passes through it, and never followed', async () => {
    const work = new MemoryWorkFiles();
    work.put('/work/files/site/index.html', '<p>hi</p>');
    work.links.add('/work/files/escape');
    work.links.add('/work/files/site/linked.css');
    const assets = new Assets({ files: work });
    for (const path of ['/work/files/escape/etc/passwd', '/work/files/site/linked.css'])
      await expect(assets.get(path)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(work.write('/work/files/escape/x', Buffer.from('x'))).rejects.toMatchObject({ code: 'forbidden' });
    expect(work.files.has('/work/files/escape/x')).toBe(false);
  });
});
