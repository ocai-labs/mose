// What a user message becomes for the model: the text, what the user attached (a note on where the files are, then the
// images and PDFs themselves as file parts, media.ts), then host context lines (local time, how the previous turn
// ended, the browser's state). Context rides on the user turn, not the system prompt, so the prompt stays cached.
import type { ChatFile, ChatImage } from '@mose/protocol';
import { sentLinks } from '@mose/protocol/user-links';
import type { FilePart, UserModelMessage } from 'ai';
import { timeContext } from '../shared/time.ts';
import { type TokenSize, tokenSize } from '../shared/tokens.ts';
import { InputError } from './conversation-deps.ts';
import { IMAGE_TOKENS, MEDIA_SHARE, mediaPart, mediaTokens } from './media.ts';

/** How the previous turn ended, when the model should know. */
export type TurnNote = 'interrupted' | 'restarted';

const NOTES: Record<TurnNote, string> = {
  interrupted: '<context>The user stopped your previous turn before it finished.</context>',
  restarted: '<context>Your previous turn was cut off when the host restarted; it did not finish.</context>',
};

/** A message's files as the host took them (work/uploads.ts): the cards the user item shows, and the text the agent
 * gets for them. */
export interface AttachedFiles {
  files: ChatFile[];
  note: string;
  /** The images and PDFs among them, as the model is shown them (media.ts references). */
  media: FilePart[];
}

/** An image sent with the message (chat.send images), saved in /work: what the user item shows, and its type. */
export type SentImage = ChatImage & { path: string; name: string; mediaType: string };

/** The note on a message's images: they are shown below, and where each is saved. */
export function imagesNote(images: readonly Pick<SentImage, 'name' | 'path'>[]): string {
  const one = images.length === 1;
  return [
    `[Images] The user attached ${one ? 'an image' : `${images.length} images`} to this message, shown below. ${one ? 'It is' : 'They are'} saved in the workspace:`,
    ...images.map(image => `- ${image.name}: ${image.path}`),
  ].join('\n');
}

export interface TurnInputOptions {
  at?: Date | number;
  note?: TurnNote | undefined;
  /** A line from the host itself, e.g. the browser was handed back. */
  context?: string | undefined;
  /** The files the user attached, as the host wrote them up (work/uploads.ts): where they are, small texts whole. */
  attachments?: string | undefined;
  /** The images and PDFs the model is shown, after the attachments note. */
  media?: readonly FilePart[] | undefined;
}

export function userMessage(
  text: string,
  { at, note, context, attachments, media }: TurnInputOptions = {},
): UserModelMessage {
  const said = [...(text ? [text] : []), ...(attachments ? [attachments] : [])];
  const host = [...(note ? [NOTES[note]] : []), ...(context ? [`<context>${context}</context>`] : []), timeContext(at)];
  const textPart = (part: string) => ({ type: 'text' as const, text: part });
  return { role: 'user', content: [...said.map(textPart), ...(media ?? []), ...host.map(textPart)] };
}

/** Context for the turn the host starts itself when the user hands the browser back. */
export const HANDBACK_CONTEXT =
  'The user finished in the browser and handed control back to you. Look at the page again and continue the task ' +
  '(a browser_task that waited for the user: call browser_task with continue set to its id).';

/** A user message's options (Conversation.send): stop ends the running turn first; its files and images; the URLs in
 * its text whose card the user kept in the composer (user-links.ts: shown after the bubble, the model gets the text). */
export interface UserSend {
  stop?: boolean;
  files?: AttachedFiles;
  images?: SentImage[];
  links?: readonly string[];
  /** A line from the host that rides on the message for the model only (topic_open's task, topic-tools.ts). */
  context?: string;
}

/** What the user item shows of a message's files, images and links. */
export type ShownAttachments = { files?: ChatFile[]; images?: ChatImage[]; links?: string[] };

/**
 * A message's files and images: what the model gets with its text (the notes, then the images and PDFs as files, and
 * the host's context line when the message has one), and what the user item shows, with the links it keeps (sentLinks: only URLs in `text`, each once, at most four). Throws an InputError when there is media but no /work to read it from (deps.media), or
 * when its media would take more than MEDIA_SHARE of the context budget.
 */
export function messageAttachments(
  { files, images, links, context }: Pick<UserSend, 'files' | 'images' | 'links' | 'context'>,
  { contextBudget, media: readable }: { contextBudget: TokenSize; media?: unknown },
  text = '',
): { input: Pick<TurnInputOptions, 'attachments' | 'media' | 'context'>; shown: ShownAttachments } {
  const pictures = images ?? [];
  const media = [
    ...pictures.map(({ path, name, mediaType }) => mediaPart({ path, name, mediaType, tokens: IMAGE_TOKENS })),
    ...(files?.media ?? []),
  ];
  if (media.length && readable === undefined)
    throw new InputError('Images and files cannot be sent here: the workspace is not available.');
  if (media.reduce((sum, part) => sum + (mediaTokens(part) ?? 0), 0) > tokenSize(contextBudget) * MEDIA_SHARE)
    throw new InputError(
      'The attached images and PDFs are too long for the model to read in one message. Send fewer or shorter files.',
    );
  const attachments = [pictures.length ? imagesNote(pictures) : '', files?.note ?? ''].filter(Boolean).join('\n\n');
  const kept = sentLinks(text, links);
  return {
    input: {
      ...(attachments ? { attachments } : {}),
      ...(media.length ? { media } : {}),
      ...(context ? { context } : {}),
    },
    shown: {
      ...(pictures.length ? { images: pictures.map(({ thumb, path, name }) => ({ thumb, path, name })) } : {}),
      ...(files ? { files: files.files } : {}),
      ...(kept.length ? { links: kept } : {}),
    },
  };
}
