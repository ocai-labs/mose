// What a reply's bubble holds that is shown as messages of their own: a line of pictures (`![alt](src)`, one or
// more), a recording or a video (the same syntax, or a link to a workspace file, by its extension), or a workspace
// file linked alone on its line (`[report.pdf](/work/report.pdf)`). Each becomes its own part, in place, between the
// text before and after it; pictures on lines next to each other are one part, shown side by side.
import { workspaceReference } from '@/lib/markdown/resource.ts';

export interface ReplyMedia {
  src: string;
  alt: string;
}

export type ReplyPart =
  | { kind: 'text'; text: string }
  | { kind: 'images'; images: ReplyMedia[] }
  | { kind: 'audio' | 'video'; media: ReplyMedia }
  | { kind: 'file'; path: string; label: string };

const AUDIO = /\.(?:mp3|wav|m4a|aac|ogg|oga|flac|opus)$/i;
const VIDEO = /\.(?:mp4|webm|mov|m4v|ogv)$/i;
const IMAGE = /\.(?:png|jpe?g|gif|webp|avif|bmp|svg)$/i;
/** `[label](target)` or `![alt](target)`, the target optionally in `<…>` and followed by a quoted title. */
const LINK = String.raw`\[([^\]\n]*)\]\(\s*<?([^\s()<>]+)>?(?:\s+"[^"\n]*")?\s*\)`;
const PICTURES = new RegExp(String.raw`^(?:!${LINK}[ \t]*)+$`);
const PICTURE = new RegExp(`!${LINK}`, 'g');
const FILE_LINK = new RegExp(`^${LINK}$`);
/** A fence line opens or closes a fenced code block. */
const FENCE = /^(`{3,}|~{3,})/;

const kindOf = (target: string): 'image' | 'audio' | 'video' | undefined => {
  const path = target.split(/[?#]/, 1)[0]!;
  return AUDIO.test(path) ? 'audio' : VIDEO.test(path) ? 'video' : IMAGE.test(path) ? 'image' : undefined;
};

/** The parts a finished line stands for, or undefined when it is text. */
function lineParts(line: string): ReplyPart[] | undefined {
  const content = line.trim();
  if (PICTURES.test(content))
    return [...content.matchAll(PICTURE)].map(([, alt = '', src = '']): ReplyPart => {
      const kind = kindOf(src);
      return kind === 'audio' || kind === 'video'
        ? { kind, media: { src, alt } }
        : { kind: 'images', images: [{ src, alt }] };
    });
  const link = FILE_LINK.exec(content);
  const path = link && workspaceReference(link[2]!);
  if (!link || !path) return undefined;
  const label = link[1]!.trim() || path.split('/').pop()!;
  const kind = kindOf(path);
  if (kind === 'image') return [{ kind: 'images', images: [{ src: link[2]!, alt: label }] }];
  if (kind) return [{ kind, media: { src: link[2]!, alt: label } }];
  return [{ kind: 'file', path, label }];
}

/**
 * The reply's bubble text cut into its parts, in order. Lines inside fenced code are text. While the reply streams
 * (`final` false) its last line may still be growing: one starting a picture or a link (`![`, `[`) is hidden until
 * it ends, so a picture never shows in the bubble first. Text parts lose the blank lines at their edges; nothing
 * lifted, the text comes back as it was (one part, none if empty).
 */
export function splitReplyMedia(text: string, final: boolean): ReplyPart[] {
  const lines = text.split(/\r?\n/);
  const code = fencedLines(lines);
  const parts: ReplyPart[] = [];
  let buffer: string[] = [];
  let changed = false;
  for (const [index, line] of lines.entries()) {
    const growing = !final && index === lines.length - 1 && !code[index];
    if (growing && /^!?\[/.test(line.trim())) {
      changed = true;
      continue;
    }
    const found = code[index] || growing ? undefined : lineParts(line);
    if (!found) {
      buffer.push(line);
      continue;
    }
    changed = true;
    // Text between two lines of pictures that is only blank lines is dropped: they stay one row.
    addText(parts, buffer);
    buffer = [];
    for (const part of found) addPart(parts, part);
  }
  if (!changed) return text.trim() ? [{ kind: 'text', text }] : [];
  addText(parts, buffer);
  return parts;
}

/** The lines as a text part, without the blank lines at its edges; none when they are all blank. */
function addText(parts: ReplyPart[], lines: string[]) {
  const text = lines
    .join('\n')
    .replace(/^(?:[ \t]*\n)+/, '')
    .trimEnd();
  if (text) parts.push({ kind: 'text', text });
}

/** The part after the others; pictures right after pictures join their row. */
function addPart(parts: ReplyPart[], part: ReplyPart) {
  const previous = parts.at(-1);
  if (part.kind === 'images' && previous?.kind === 'images') previous.images.push(...part.images);
  else parts.push(part);
}

/** Whether each line is in a fenced code block (``` or ~~~), its fence lines included. */
function fencedLines(lines: string[]): boolean[] {
  let fence: string | undefined;
  return lines.map(line => {
    const marker = FENCE.exec(line.trim())?.[1];
    if (fence === undefined) {
      fence = marker;
      return marker !== undefined;
    }
    if (marker && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = undefined;
    return true;
  });
}
