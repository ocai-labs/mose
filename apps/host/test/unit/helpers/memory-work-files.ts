// /work in memory, answering the way the box's file service does (box/stack/docker/files.mjs): the same path check,
// versions as SHA-256, 'absent' and version-checked writes, and `forbidden` for a symbolic link anywhere on the way
// (the service opens every folder without following links). `links` names the paths that are links in this fake.
import { createHash } from 'node:crypto';
import { WorkFileError, type WorkFileInfo, type WorkFiles } from '../../../src/work/files.ts';
import { workPath } from '../../../src/work/paths.ts';

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

export class MemoryWorkFiles implements WorkFiles {
  readonly files = new Map<string, { bytes: Buffer; mtimeMs: number }>();
  readonly links = new Set<string>();
  /** Every request, as `op path`. */
  readonly calls: string[] = [];
  /** Makes every request fail with this code (the box is down: 'unavailable'). */
  failWith: WorkFileError['code'] | undefined;
  #clock = Date.parse('2026-12-07T10:00:00Z');

  #check(op: string, path: string): string {
    this.calls.push(`${op} ${path}`);
    let checked: string;
    try {
      checked = workPath(path);
    } catch {
      throw new WorkFileError('invalid_path');
    }
    if (this.failWith) throw new WorkFileError(this.failWith);
    const parts = checked.split('/');
    for (let i = 3; i <= parts.length; i++)
      if (this.links.has(parts.slice(0, i).join('/'))) throw new WorkFileError('forbidden');
    return checked;
  }

  put(path: string, content: string | Buffer, mtimeMs = this.#clock++) {
    this.files.set(path, { bytes: Buffer.from(content), mtimeMs });
  }

  text(path: string): string | undefined {
    return this.files.get(path)?.bytes.toString('utf8');
  }

  async read(path: string) {
    const file = this.files.get(this.#check('read', path));
    if (!file) throw new WorkFileError('not_found');
    return { bytes: file.bytes, size: file.bytes.length, mtimeMs: file.mtimeMs, version: sha(file.bytes) };
  }

  async stat(path: string): Promise<WorkFileInfo | undefined> {
    const file = this.files.get(this.#check('stat', path));
    return file && { size: file.bytes.length, mtimeMs: file.mtimeMs };
  }

  async write(path: string, bytes: Uint8Array, options: { expectedVersion?: string } = {}) {
    const checked = this.#check('write', path);
    const current = this.files.get(checked);
    const expected = options.expectedVersion;
    if (current && expected === 'absent') throw new WorkFileError('exists');
    if (!current && expected !== undefined && expected !== 'absent') throw new WorkFileError('not_found');
    if (current && expected !== undefined && expected !== 'absent' && sha(current.bytes) !== expected)
      throw new WorkFileError('conflict');
    const file = { bytes: Buffer.from(bytes), mtimeMs: this.#clock++ };
    this.files.set(checked, file);
    return { size: file.bytes.length, mtimeMs: file.mtimeMs, version: sha(file.bytes) };
  }

  async remove(path: string) {
    if (!this.files.delete(this.#check('remove', path))) throw new WorkFileError('not_found');
  }

  async list(dir: string) {
    const checked = this.#check('list', dir);
    const entries = [...this.files]
      .filter(([path]) => path.startsWith(`${checked}/`) && !path.slice(checked.length + 1).includes('/'))
      .map(([path, file]) => ({ name: path.slice(checked.length + 1), size: file.bytes.length, mtimeMs: file.mtimeMs }))
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    return { entries, truncated: false };
  }

  async close() {}
}
