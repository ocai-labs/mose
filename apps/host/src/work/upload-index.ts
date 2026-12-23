// The Library's list of what the user uploaded: one record per file or folder under /work/uploads, in
// <stateDir>/uploads.json. The files themselves stay in the box; the index says what they are, so listing them needs
// no request to the box. A file is never moved, so its path is its identity and old message cards keep pointing at it;
// a deleted upload keeps its record (deletedAt), so those cards can say the file was deleted.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { UploadListing } from '@mose/protocol';
import { uploadPath } from './paths.ts';

/** A folder's file: its path inside the folder and its size. */
export interface FolderEntry {
  path: string;
  size: number;
}
/** What the index keeps: an upload as the page lists it. */
export type UploadRecord = UploadListing;

/** Files inside folders, across one upload (a folder counts once toward the file limit). */
export const MAX_FOLDER_FILES = 500;
/** Characters of one path inside a folder. */
export const MAX_FOLDER_PATH = 1000;
const MAX_NAME = 120;
/** Where a file uploaded on the Library page (not with a message) was "attached". */
export const LIBRARY = 'library';

const iso = (value: unknown): value is string => typeof value === 'string' && !Number.isNaN(Date.parse(value));
const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** A folder's file list as kept: paths inside it (no empty, `.` or `..` part) with sizes. */
export const validMembers = (value: unknown): value is FolderEntry[] =>
  Array.isArray(value) &&
  value.length <= MAX_FOLDER_FILES &&
  value.every(
    entry =>
      entry &&
      typeof entry.path === 'string' &&
      entry.path.length > 0 &&
      entry.path.length <= MAX_FOLDER_PATH &&
      !entry.path.split('/').some((part: string) => !part || part === '.' || part === '..') &&
      count(entry.size),
  );

/** A record as read back from disk; anything malformed is dropped. */
export function storedRecord(value: unknown): UploadRecord | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  const path = uploadPath(record.path);
  if (
    !path ||
    typeof record.name !== 'string' ||
    !record.name ||
    typeof record.kind !== 'string' ||
    !/^[a-z0-9]{1,16}$/.test(record.kind) ||
    (record.size !== undefined && !count(record.size)) ||
    !iso(record.uploadedAt) ||
    typeof record.conversation !== 'string' ||
    !record.conversation ||
    (record.deletedAt !== undefined && !iso(record.deletedAt)) ||
    (record.files !== undefined && !count(record.files)) ||
    (record.members !== undefined && !validMembers(record.members))
  )
    return undefined;
  return {
    path,
    name: record.name.slice(0, MAX_NAME),
    kind: record.kind,
    ...(record.size !== undefined ? { size: record.size as number } : {}),
    uploadedAt: record.uploadedAt as string,
    conversation: record.conversation.slice(0, 100),
    ...(record.files !== undefined ? { files: record.files as number } : {}),
    ...(record.members !== undefined ? { members: record.members as FolderEntry[] } : {}),
    ...(record.deletedAt !== undefined ? { deletedAt: record.deletedAt as string } : {}),
  };
}

const newestFirst = (a: UploadRecord, b: UploadRecord) =>
  b.uploadedAt.localeCompare(a.uploadedAt) || a.path.localeCompare(b.path);

/** `<stateDir>/uploads.json`, written atomically and owner-only, like the host's other state. */
export class UploadIndex {
  readonly file: string;
  readonly #records = new Map<string, UploadRecord>();
  readonly #log: (line: string) => void;

  constructor(file: string, log: (line: string) => void = () => {}) {
    this.file = file;
    this.#log = log;
    if (!existsSync(file)) return;
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8')) as { records?: unknown };
      for (const value of Array.isArray(saved.records) ? saved.records : []) {
        const record = storedRecord(value);
        if (record) this.#records.set(record.path, record);
      }
    } catch (error) {
      // Kept aside rather than overwritten.
      this.#log(`[uploads] index unreadable, starting a new one: ${(error as Error).message}`);
      try {
        renameSync(file, `${file}.bad-${Date.now()}`);
      } catch {
        /* the next write replaces it */
      }
    }
  }

  /** Every record, deleted ones included (the page marks their message cards), newest first. */
  all(): UploadRecord[] {
    return [...this.#records.values()].sort(newestFirst);
  }

  get(path: string): UploadRecord | undefined {
    return this.#records.get(path);
  }

  /** Adds records not listed yet (a path is listed once). */
  add(records: readonly UploadRecord[]): void {
    let changed = false;
    for (const value of records) {
      const record = storedRecord(value);
      if (!record || this.#records.has(record.path)) continue;
      this.#records.set(record.path, record);
      changed = true;
    }
    if (changed) this.#write();
  }

  /** Changes a live record (a rename, where it was first attached); false when there is none. */
  update(path: string, change: Partial<Pick<UploadRecord, 'name' | 'conversation'>>): boolean {
    const record = this.#records.get(path);
    if (!record || record.deletedAt) return false;
    Object.assign(record, change);
    this.#write();
    return true;
  }

  /** Marks a record deleted; it stays so old message cards can say the file was deleted. */
  markDeleted(path: string, at = new Date()): void {
    const record = this.#records.get(path);
    if (!record || record.deletedAt) return;
    record.deletedAt = at.toISOString();
    this.#write();
  }

  #write(): void {
    const body = { version: 1, records: [...this.#records.values()] };
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      const temp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(temp, `${JSON.stringify(body)}\n`, { mode: 0o600 });
      renameSync(temp, this.file);
    } catch (error) {
      this.#log(`[uploads] index write failed: ${(error as Error).message}`);
    }
  }
}
