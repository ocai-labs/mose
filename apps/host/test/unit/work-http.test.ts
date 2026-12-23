// GET /api/work/file: a /work file's bytes for the page. Pictures, audio and video show inline (sandboxed); anything
// else, HTML and PDF included, is a download that never runs on the host's origin; a path outside /work is refused.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { serveWorkFile } from '../../src/work/http.ts';
import { MemoryWorkFiles } from './helpers/memory-work-files.ts';

const servers: http.Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise(resolve => server.close(resolve));
});

async function serve(work: MemoryWorkFiles | undefined) {
  const server = http.createServer((req, res) => void serveWorkFile(req, res, undefined, work));
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/work/file`;
  return (path: string, init?: RequestInit) => fetch(`${base}?path=${encodeURIComponent(path)}`, init);
}

describe('/api/work/file', () => {
  it('serves a picture inline in a sandbox, and anything else (a PDF too) as a download', async () => {
    const work = new MemoryWorkFiles();
    work.put('/work/uploads/2026-12-07/a-cat.png', Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]));
    work.put('/work/files/page.html', '<script>alert(1)</script>');
    work.put('/work/files/report.pdf', '%PDF-1.7\n1 0 obj\n<< /OpenAction << /S /JavaScript >> >>\n');
    const get = await serve(work);
    const picture = await get('/work/uploads/2026-12-07/a-cat.png');
    expect(picture.status).toBe(200);
    expect(picture.headers.get('content-type')).toBe('image/png');
    expect(picture.headers.get('content-security-policy')).toContain('sandbox');
    expect(picture.headers.get('cache-control')).toContain('immutable');
    const page = await get('/work/files/page.html');
    expect(page.headers.get('content-type')).toBe('application/octet-stream');
    expect(page.headers.get('content-disposition')).toMatch(/^attachment; filename="page.html"/);
    expect(page.headers.get('x-content-type-options')).toBe('nosniff');
    const pdf = await get('/work/files/report.pdf');
    expect(pdf.headers.get('content-type')).toBe('application/octet-stream');
    expect(pdf.headers.get('content-disposition')).toMatch(/^attachment; filename="report.pdf"/);
    const again = await get('/work/uploads/2026-12-07/a-cat.png', {
      headers: { 'if-none-match': picture.headers.get('etag')! },
    });
    expect(again.status).toBe(304);
  });

  it('refuses a path outside /work, a link, and answers 503 without the workspace', async () => {
    const work = new MemoryWorkFiles();
    work.links.add('/work/escape');
    const get = await serve(work);
    for (const path of ['/work/../etc/passwd', '/etc/passwd', '/work/%2e%2e/etc/passwd', '/Work/a.png'])
      expect((await get(path)).status).toBe(400);
    expect((await get('/work/escape/etc/passwd')).status).toBe(403);
    expect((await get('/work/missing.png')).status).toBe(404);
    expect((await (await serve(undefined))('/work/a.png')).status).toBe(503);
  });
});
