export const MAX_FILE_BYTES: number;
export const MAX_HEADER_BYTES: number;
export const MAX_LIST_ENTRIES: number;

export type FrameHeader = Record<string, unknown>;
export interface Frame {
  header: FrameHeader;
  body: Buffer;
}
/** 4-byte big-endian header length, the JSON header, then the body; a body sets `header.body` to its length. */
export function encodeFrame(header: FrameHeader, body?: Uint8Array): Buffer;
export class FrameReader {
  constructor(maxBody?: number);
  /** The frames this chunk completes. Throws on a malformed or oversized frame. */
  push(chunk: Uint8Array): Frame[];
}
/** The names below /work that a path walks through, or undefined when the path is not acceptable. */
export function workParts(path: unknown): string[] | undefined;
/** One request's answer as [header, body?]; only meaningful inside the files container. */
export function answer(request: FrameHeader, body: Uint8Array): [FrameHeader, Buffer?];
