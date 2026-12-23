// The model's document tools: doc_write and doc_read over /work/documents (docs.ts), and deck_write for decks the page
// renders, edits and exports (apps/web/src/lib/preview/deck.ts). A deck is typed arguments the host checks and writes,
// never a format described in the prompt. A written document
// shows in the conversation as a `doc` card that opens it.
import { randomUUID } from 'node:crypto';
import type { ChatItem, DocListing } from '@mose/protocol';
import { z } from 'zod';
import { type HostTool, ToolError, textOutcome } from '../tools/host-tool.ts';
import { DocError, type DocStore, MAX_DOC_CHARS, MAX_TITLE_CHARS } from './docs.ts';
import { WorkFileError, type WorkFiles } from './files.ts';
import { DOCS_DIR, UPLOADS_DIR, WORK_ROOT, WorkPathError, workPath } from './paths.ts';

const LAYOUTS = ['cover', 'content', 'statement'] as const;
const MAX_PAGES = 120;
const MAX_POINTS = 6;

export interface DocToolsDeps {
  docs: DocStore;
  files: Pick<WorkFiles, 'write'>;
  /** Puts an item into a conversation (its card shows at once), as part of the turn that made it. */
  post(conversation: string, item: ChatItem, turnId: string): void;
}

/** A refusal the model can act on: its own message for ours and the file service's, a generic one otherwise. */
function refused(error: unknown): never {
  if (error instanceof DocError || error instanceof WorkFileError || error instanceof WorkPathError)
    throw new ToolError(error.message);
  throw error;
}

/** The deck's workspace path: a bare name goes to /work, and the .deck.json ending is added when missing. */
export function deckPath(file: string): string {
  let path = file.trim();
  if (!path) throw new WorkPathError('Name the deck file.');
  if (!path.startsWith('/')) path = `${WORK_ROOT}/${path}`;
  if (!/\.deck\.json$/i.test(path)) path = `${path.replace(/\.json$/i, '')}.deck.json`;
  workPath(path);
  if (path.startsWith(`${UPLOADS_DIR}/`) || path.startsWith(`${DOCS_DIR}/`))
    throw new WorkPathError(`Decks cannot be written into ${UPLOADS_DIR} or ${DOCS_DIR}.`);
  if (!/^\/work\/[\w ./-]+\.deck\.json$/i.test(path))
    throw new WorkPathError('Deck file names may use letters, digits, spaces, dots, dashes and underscores.');
  return path;
}

const text = (value: unknown, where: string, limit: number, required = false): string | undefined => {
  if (value === undefined || value === null || value === '') {
    if (required) throw new ToolError(`Missing ${where}.`);
    return undefined;
  }
  if (typeof value !== 'string') throw new ToolError(`${where} must be text.`);
  if (value.length > limit) throw new ToolError(`${where} is longer than ${limit} characters.`);
  return value;
};

/** The deck as the page reads it, or a ToolError that names the page and field to fix. */
export function checkDeck(args: { name?: unknown; accent?: unknown; pages?: unknown }) {
  const pages = args.pages;
  if (!Array.isArray(pages) || !pages.length) throw new ToolError('The deck has no pages.');
  if (pages.length > MAX_PAGES) throw new ToolError(`The deck has more than ${MAX_PAGES} pages; split it.`);
  const accent = args.accent === undefined ? undefined : String(args.accent);
  if (accent !== undefined && !/^#[0-9a-f]{6}$/i.test(accent)) throw new ToolError('accent must be #rrggbb.');
  return {
    deck: 1,
    name: text(args.name, 'name', 200, true)!.trim(),
    ...(accent ? { accent: accent.toLowerCase() } : {}),
    pages: pages.map((value: unknown, index) => {
      const where = (field: string) => `${field} on page ${index + 1}`;
      if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new ToolError(`Page ${index + 1} has an invalid format.`);
      const page = value as Record<string, unknown>;
      if (!LAYOUTS.includes(page.layout as (typeof LAYOUTS)[number]))
        throw new ToolError(`${where('layout')} must be one of ${LAYOUTS.join(', ')}.`);
      const points = page.points;
      if (
        points !== undefined &&
        (!Array.isArray(points) || points.some(point => typeof point !== 'string' || point.length > 400))
      )
        throw new ToolError(`${where('points')} must be a list of text, each at most 400 characters.`);
      if (Array.isArray(points) && points.length > MAX_POINTS)
        throw new ToolError(`${where('points')}: at most ${MAX_POINTS}; move the rest to another page.`);
      const fields = {
        subheading: text(page.subheading, where('subheading'), 300),
        picture: text(page.picture, where('picture'), 2048),
        caption: text(page.caption, where('caption'), 300),
        speakerNotes: text(page.speakerNotes, where('speakerNotes'), 8000),
      };
      return {
        layout: page.layout,
        heading: text(page.heading, where('heading'), 300, true),
        ...(Array.isArray(points) && points.length ? { points } : {}),
        ...Object.fromEntries(Object.entries(fields).filter(([, field]) => field !== undefined)),
      };
    }),
  };
}

const docCard = (doc: DocListing): ChatItem => ({
  id: `doc-${randomUUID()}`,
  kind: 'doc',
  docId: doc.docId,
  title: doc.title,
  summary: doc.summary,
  updatedAt: doc.updatedAt,
});

const id = z.string().min(1).max(4096);

export function docTools(deps: DocToolsDeps): HostTool[] {
  const write: HostTool<{ title: string; markdown: string; docId?: string | undefined }> = {
    name: 'doc_write',
    description: `Write long content as a Markdown document; the user sees it as a card in the chat that opens it. Documents are Markdown files in ${DOCS_DIR}/, named after the title, and docId is the file's path. Omit docId to create one; pass docId and the complete new content to replace a document (it keeps its name). Titles have at most ${MAX_TITLE_CHARS} characters, bodies at most ${MAX_DOC_CHARS}. Returns docId.`,
    inputSchema: z.object({
      title: z.string().min(1).max(1000),
      markdown: z.string().min(1),
      docId: id.optional().describe('The document to replace; omit to create a new one.'),
    }),
    execute: async ({ title, markdown, docId }, { scope }) => {
      const doc = await deps.docs.write({ title, markdown, docId }).catch(refused);
      deps.post(scope.conversation, docCard(doc), scope.turnId);
      return textOutcome(true, JSON.stringify({ docId: doc.docId, title: doc.title, updated: docId !== undefined }));
    },
  };
  const read: HostTool<{ docId?: string | undefined }> = {
    name: 'doc_read',
    description: `Read a whole document by docId (its path in ${DOCS_DIR}/); omit docId to list the 20 most recent documents with their ids, titles and summaries.`,
    inputSchema: z.object({ docId: id.optional() }),
    execute: async ({ docId }) => {
      if (docId === undefined) {
        const docs = await deps.docs.list(20).catch(refused);
        return textOutcome(
          true,
          JSON.stringify(docs.map(({ docId, title, summary, updatedAt }) => ({ docId, title, summary, updatedAt }))),
        );
      }
      const { listing: _listing, ...doc } = await deps.docs.read(docId).catch(refused);
      return textOutcome(true, JSON.stringify(doc));
    },
  };
  const short = (limit: number, description: string) => z.string().max(limit).optional().describe(description);
  const deck: HostTool<{ file: string; name: string; accent?: string | undefined; pages: unknown[] }> = {
    name: 'deck_write',
    description: `Write a presentation as a deck file in the workspace (${WORK_ROOT}/<file>.deck.json). The user previews it in the page, edits its text and exports PPTX or PDF. Writing to an existing file replaces it. Returns the path and a Markdown link to put in the chat.`,
    inputSchema: z.object({
      file: z
        .string()
        .min(1)
        .max(1024)
        .describe('File name or /work path, such as q3-review or /work/talks/q3-review.deck.json'),
      name: z.string().min(1).max(200).describe('The deck title'),
      accent: z.string().optional().describe('Optional accent colour, #rrggbb'),
      pages: z
        .array(
          z.object({
            layout: z.enum(LAYOUTS),
            heading: z.string().max(300).describe('Page heading'),
            subheading: short(300, 'Optional line under the heading'),
            points: z.array(z.string().max(400)).optional().describe(`Optional points, at most ${MAX_POINTS}`),
            picture: short(2048, 'Optional image: a workspace path relative to the deck file, or an https URL'),
            caption: short(300, 'Optional picture caption'),
            speakerNotes: short(8000, 'Optional speaker notes'),
          }),
        )
        .min(1),
    }),
    execute: async args => {
      let path: string;
      try {
        path = deckPath(args.file);
      } catch (error) {
        refused(error);
      }
      const checked = checkDeck(args);
      await deps.files.write(path, Buffer.from(`${JSON.stringify(checked, null, 2)}\n`, 'utf8')).catch(refused);
      const label = checked.name.replace(/[[\]\n\r]/g, ' ');
      return textOutcome(true, JSON.stringify({ path, pages: checked.pages.length, link: `[${label}](${path})` }));
    },
  };
  return [write, read, deck];
}
