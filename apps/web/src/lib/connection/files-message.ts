// The composer's documents and folders, kept per conversation like its draft, and a message with files on its way:
// the files go up into the Library (uploads.add) first, then the message with them by reference (chat.send's files),
// so the agent gets their paths. It runs here, not in the composer, so leaving the conversation meanwhile neither
// loses the message nor keeps it to send again.
import type { UploadListing } from '@mose/protocol';
import { type PendingFile, uploadedFiles, wireFiles } from '@/lib/chat/attachments.ts';
import type { PreparedImage } from '@/lib/chat/images.ts';
import { composerGate } from '@/lib/chat/turn.ts';
import { t } from '@/lib/i18n.ts';
import { chatOf } from './conversations.ts';
import { isUnavailable } from './domain.ts';
import type { Session } from './session.ts';

/** A message with files as the composer hands it over: its draft as typed, the text that goes (with any quote), and
 * what is attached. */
export interface FilesMessage {
  draft: string;
  text: string;
  images: readonly PreparedImage[];
  files: readonly PendingFile[];
  /** The URLs in the text whose card the user kept (user-links.ts). */
  links?: readonly string[];
}
/** How a message with files ended: uploaded (its files are in the Library), went (the words and images too), and why
 * not when the upload failed. */
export interface FilesSent {
  message: FilesMessage;
  uploaded: boolean;
  went: boolean;
  error: string;
}

export class ComposerFiles {
  readonly #session: Session;
  #drafts = new Map<string, readonly PendingFile[]>();
  /** Each conversation's message with files while its files go up: a composer shown again meanwhile waits on it. */
  #sending = new Map<string, Promise<FilesSent>>();

  constructor(session: Session) {
    this.#session = session;
  }

  /** The documents and folders a conversation's composer left attached, not yet uploaded. */
  draft(conversation: string): readonly PendingFile[] {
    return this.#drafts.get(conversation) ?? [];
  }

  setDraft(conversation: string, files: readonly PendingFile[]) {
    if (files.length) this.#drafts.set(conversation, files);
    else this.#drafts.delete(conversation);
  }

  /** The conversation's message with files still on its way, if any. */
  sending(conversation: string): Promise<FilesSent> | undefined {
    return this.#sending.get(conversation);
  }

  /**
   * The files go up, then the message with them (its text may be empty). stop (Stop and send) stops the turn only if it
   * can still be stopped when the message goes. Once the files are up they no longer wait in the conversation's
   * draft, and once the message went neither do its draft (if unchanged) and images; anything added meanwhile stays.
   * One at a time per conversation.
   */
  send(conversation: string, message: FilesMessage, stop = false): Promise<FilesSent> {
    const running = this.#sending.get(conversation);
    if (running) return running;
    const sending = this.#uploadThenSend(conversation, message, stop).finally(() => this.#sending.delete(conversation));
    this.#sending.set(conversation, sending);
    return sending;
  }

  async #uploadThenSend(conversation: string, message: FilesMessage, stop: boolean): Promise<FilesSent> {
    const session = this.#session;
    let added: UploadListing[];
    try {
      added = await session.domains.library.addUploads(wireFiles(message.files));
    } catch (reason) {
      const error = isUnavailable(reason)
        ? t('This feature is not connected yet.')
        : reason instanceof Error
          ? reason.message
          : String(reason);
      return { message, uploaded: false, went: false, error };
    }
    // Every file must go with the message: one the answer does not name keeps the whole message in the composer.
    const files = uploadedFiles(message.files, added);
    if (!files)
      return {
        message,
        uploaded: false,
        went: false,
        error: t("Couldn't attach the uploaded files. Try sending again."),
      };
    this.setDraft(
      conversation,
      notSent(this.draft(conversation), message.files, file => file.id),
    );
    const { text, images, links } = message;
    const stopNow = stop && composerGate(chatOf(session.store.get().conversations, conversation).turn).stop;
    const empty = !text.trim() && images.length === 0 && files.length === 0;
    const went = empty || session.send(conversation, text, images, stopNow, files, links);
    if (went) {
      if (session.draft(conversation) === message.draft) session.setDraft(conversation, '');
      session.setDraftImages(
        conversation,
        notSent(session.draftImages(conversation), images, image => image.data),
      );
    }
    return { message, uploaded: true, went, error: '' };
  }
}

/** What is still attached after a message went: everything but what went with it, told apart by key. */
export function notSent<T, S>(attached: readonly T[], sent: readonly S[], key: (item: T | S) => unknown): T[] {
  const gone = new Set(sent.map(key));
  return attached.filter(item => !gone.has(key(item)));
}
