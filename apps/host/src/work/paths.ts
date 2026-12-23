// The one place that says what a /work path is. /work is the box's work volume (box/stack/compose.yaml, service
// `files`); the host never opens it itself but asks the box's file service (files.ts), and every path the host sends
// there, takes from a page or gets from the model passes through workPath first. The service checks again inside the
// box: it takes the same names (workParts) and opens every folder on the way without following links, so a symbolic
// link cannot lead outside /work (box/stack/docker/files.mjs and its tests in box/stack/test/files).
//
// A path is taken exactly as given: never decoded, normalized or case-folded (the volume is case-sensitive, so
// /Work/a is not /work/a). Refused: anything not under /work/, an empty, `.` or `..` segment, a backslash, a control
// character, a percent-encoded separator, dot or NUL (a later decode must not turn it into another path), and names
// longer than the volume takes.
import { workParts } from '@mose/stack/files';

export const WORK_ROOT = '/work';
export const UPLOADS_DIR = '/work/uploads';
export const DOCS_DIR = '/work/documents';
/** Images the agent made (image_generate). */
export const IMAGES_DIR = '/work/images';

/** A path refused by workPath; the message is worded for the model and the page. */
export class WorkPathError extends Error {}

/** `%2e` (dot), `%2f` and `%5c` (separators) and `%00`, in either case. */
const ENCODED = /%(?:2e|2f|5c|00)/i;

/** The path when it names something inside /work, else a WorkPathError. */
export function workPath(value: unknown): string {
  if (typeof value !== 'string' || !value) throw new WorkPathError('Name a file in the workspace (/work/…).');
  if (!value.startsWith(`${WORK_ROOT}/`) || ENCODED.test(value) || !workParts(value))
    throw new WorkPathError('Only files in the workspace (/work/…) can be used.');
  return value;
}

/** The path when it is valid and inside `dir` (a /work folder), else undefined. */
export function pathIn(dir: string, value: unknown): string | undefined {
  try {
    const path = workPath(value);
    return path.startsWith(`${dir}/`) ? path : undefined;
  } catch {
    return undefined;
  }
}

/** An upload's path (/work/uploads/…), or undefined. */
export const uploadPath = (value: unknown): string | undefined => pathIn(UPLOADS_DIR, value);

/** A file inside a folder: `relative` is '/'-separated and may not climb out; the result is checked like any path. */
export function childPath(dir: string, relative: string): string {
  return workPath(`${dir}/${relative}`);
}
