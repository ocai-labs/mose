// System Files: the agent's memory folder as a tree the user reads and edits, each file with a note on who writes it
// and its version history (the memory folder is a git repository). Every request carries a requestId its answer echoes.
import { z } from 'zod';
import { kindsOf, opt, str, tagged } from './shape.ts';

const requestId = str;

/** Who writes a file: the user by hand, the agent, or the host itself (generated). */
export const FileWriterSchema = z.enum(['user', 'agent', 'system']);
export type FileWriter = z.infer<typeof FileWriterSchema>;

/** What happens to a hand edit: kept, overwritten by the next write, or not allowed at all. */
export const HandEditsSchema = z.enum(['kept', 'overwritten', 'readOnly']);
export type HandEdits = z.infer<typeof HandEditsSchema>;

/** The "About this file" note. known: the host has a description for this path (else a generic one). */
export const FileAboutSchema = z.object({
  purpose: str,
  writers: z.array(FileWriterSchema),
  handEdits: HandEditsSchema,
  readOnly: z.boolean(),
  note: opt(str),
  known: z.boolean(),
});
export type FileAbout = z.infer<typeof FileAboutSchema>;

/** A file in the tree: path relative to the memory folder ("people/ada.md"), modifiedAt ISO, size in bytes. */
export const SystemFileEntrySchema = z.object({
  path: str,
  format: z.enum(['markdown', 'json']),
  size: z.number(),
  modifiedAt: str,
  readOnly: z.boolean(),
});
export type SystemFileEntry = z.infer<typeof SystemFileEntrySchema>;

/** One version in a file's history: the commit, its ISO date and message. */
export const MemoryCommitSchema = z.object({ hash: str, date: str, message: str });
export type MemoryCommit = z.infer<typeof MemoryCommitSchema>;

/** A file opened: its text (cut off past the host's limit: truncated), the version a write must name, the note and
 * its history, newest first. */
export const SystemFileContentSchema = SystemFileEntrySchema.extend({
  content: str,
  truncated: z.boolean(),
  version: str,
  about: FileAboutSchema,
  history: z.array(MemoryCommitSchema),
});
export type SystemFileContent = z.infer<typeof SystemFileContentSchema>;

export const systemFilesClientMessages = [
  /** The tree; also what the Library's search looks through. */
  tagged('files.list', { requestId }),
  tagged('files.read', { requestId, path: str }),
  /** version: the one the editor loaded; the host refuses a write over a newer file. */
  tagged('files.write', { requestId, path: str, content: str, version: str }),
  /** Puts the file back as it was at `hash` (a new version on top); version as for files.write. */
  tagged('files.restore', { requestId, path: str, hash: str, version: str }),
] as const;

export const systemFilesServerMessages = [
  /** folders: every folder, empty ones too ("people", "people/work"). */
  tagged('files.listing', { requestId, folders: z.array(str), files: z.array(SystemFileEntrySchema) }),
  /** The answer to files.read, .write and .restore; saved: a write or restore went in. */
  tagged('files.content', { requestId, saved: opt(z.boolean()), file: SystemFileContentSchema }),
] as const;

export const SYSTEM_FILES_KINDS = kindsOf(systemFilesClientMessages);
