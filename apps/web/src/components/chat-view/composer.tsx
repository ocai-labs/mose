import { MAX_IMAGES, MAX_INPUT } from '@mose/protocol';
import { ArrowUp, FileUp, FolderUp, Plus, Square, X } from 'lucide-react';
import {
  type ClipboardEvent,
  type KeyboardEvent,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import { pageColumn } from '@/components/page-layout.tsx';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupTextarea } from '@/components/ui/input-group';
import { firstFreeId, useComposerFiles } from '@/hooks/use-composer-files.ts';
import { type DictationProblem, type DictationResult, useDictation } from '@/hooks/use-dictation.ts';
import { PageContext } from '@/hooks/use-page.ts';
import {
  attachmentLabel,
  emptyFilesMessage,
  formatSize,
  MAX_FILE_BYTES,
  MAX_FILES,
  type PendingFile,
  type PickedFolder,
  pickedFolders,
  sizeLimit,
} from '@/lib/chat/attachments.ts';
import { IMAGE_TYPES, type PreparedImage, prepareImage } from '@/lib/chat/images.ts';
import { quoteText } from '@/lib/chat/reply-quote.ts';
import { composerGate } from '@/lib/chat/turn.ts';
import { useAppState, useConversation, useCurrent, useServices, useSituation } from '@/lib/connection/context.ts';
import { NEW_TOPIC } from '@/lib/connection/conversations.ts';
import { type FilesSent, notSent } from '@/lib/connection/files-message.ts';
import { mergeDraft } from '@/lib/connection/session.ts';
import { FLOATING_FILL, SOFT_SHADOW } from '@/lib/floating.ts';
import { intlLocale, t } from '@/lib/i18n.ts';
import { micReady } from '@/lib/services.ts';
import { cn } from '@/lib/utils';
import { insertDictation, settingsFix, sttErrorText } from '@/lib/voice/dictation.ts';
import { AttachmentError, SituationBar } from './composer-bar.tsx';
import { ComposerLinkCard, useComposerLink } from './composer-link.tsx';
import { FileTile } from './file-chip.tsx';
import { ImageTile, PreparingTile } from './image-tile.tsx';
import type { ReplyDraft, ReplyFrom } from './reply.ts';
import { composerIcon, DictationBar, dictating, MicButton } from './voice.tsx';

/** Where ChatView hands files and folders dropped anywhere on the conversation; set while the composer is mounted. */
export type DropTarget = RefObject<((files: File[], folders?: PickedFolder[]) => void) | null>;
type Quote = { text: string; from: ReplyFrom };
type PendingImage = PreparedImage & { id: number };

/** The quoted message as Markdown above the user's words: how a reply reaches the agent and the transcript. */
const withQuote = (text: string, quote: Quote | undefined) => (quote ? quoteText(quote.text, text) : text);

interface ComposerProps {
  compact: boolean;
  dropRef: DropTarget;
  /** The browser wait's Take control opens the browser beside the chat. */
  onOpenBrowser(): void;
  reply: ReplyDraft | undefined;
  onConsumeReply(): void;
}

/**
 * Takes a message whenever the situation lets it (connected, and the host's turn says send), also while the agent
 * works: the host steers it into the running turn. Ctrl+Enter while the turn can be stopped is Stop and send: the
 * turn ends first and the message starts the next one. The composer bar above it says what blocks the user.
 */
export function Composer({ compact, dropRef, onOpenBrowser, reply, onConsumeReply }: ComposerProps) {
  const { session } = useServices();
  const conversation = useCurrent();
  const chat = useConversation();
  const agentName = useAppState(state => state.agentName);
  // The empty topic takes one message, which creates it; nothing more until the host answers.
  const creating = useAppState(state => conversation === NEW_TOPIC && state.creatingTopic);
  const situation = useSituation();
  const blocked = situation.blocked.send || creating;
  // The draft is kept per conversation (ChatView mounts one composer per conversation).
  const [draft, setDraft] = useState(() => session.draft(conversation));
  useEffect(() => session.setDraft(conversation, draft), [session, conversation, draft]);
  const [quote, setQuote] = useState<Quote>();
  // The card of a URL the draft holds (composer-link.tsx); a new topic's first message carries no links.
  const link = useComposerLink(draft, conversation === NEW_TOPIC);
  const nextId = useRef(firstFreeId(session.files.draft(conversation)));
  // Attached images are kept per conversation too (a refused new topic's come back here).
  const [images, setImages] = useState<PendingImage[]>(() =>
    session.draftImages(conversation).map(image => ({ ...image, id: nextId.current++ })),
  );
  useEffect(
    () =>
      session.setDraftImages(
        conversation,
        images.map(({ id: _id, ...image }) => image),
      ),
    [session, conversation, images],
  );
  const [preparing, setPreparing] = useState(0);
  // A refused attachment: a red line above the composer that goes by itself. The number restarts the timer when the
  // same message comes again.
  const [error, setError] = useState({ text: '', seq: 0 });
  const showError = (text: string) => setError(previous => ({ text, seq: previous.seq + 1 }));
  const fileRef = useRef<HTMLInputElement>(null);
  const folderRef = useRef<HTMLInputElement>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  // Attached plus still being prepared, so quick successive adds respect the limit.
  const takenImages = useRef(images.length);
  const shownImages = useRef(images);
  shownImages.current = images;
  const attached = useComposerFiles(conversation, nextId, change => setPreparing(count => count + change), showError);
  const dictation = useComposerDictation(textRef, setDraft);
  const { files } = attached;
  // A message with files on its way (the session's, so also one sent before this composer was shown again): Send
  // waits for it. Once it went, only what went with it leaves the composer; anything added meanwhile stays.
  const [sending, setSending] = useState(() => session.files.sending(conversation));
  const sentQuote = useRef<Quote>(undefined);
  const afterFiles = ({ message, uploaded, went, error }: FilesSent) => {
    if (uploaded) attached.uploaded(message.files);
    if (went) {
      setDraft(current => (current === message.draft ? '' : current));
      setQuote(current => (current === sentQuote.current ? undefined : current));
      const kept = notSent(shownImages.current, message.images, image => image.data);
      takenImages.current -= shownImages.current.length - kept.length;
      setImages(list => notSent(list, message.images, image => image.data));
    }
    showError(error);
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: afterFiles is read when the message settles, not a trigger
  useEffect(() => {
    if (!sending) return;
    let live = true;
    void sending.then(result => {
      if (!live) return;
      setSending(undefined);
      afterFiles(result);
    });
    return () => {
      live = false;
    };
  }, [sending]);

  // Reply on a message shows it as a quote card above the field; the draft is left as it is. Sending puts the quote
  // above the words as Markdown.
  useEffect(() => {
    if (!reply) return;
    setQuote({ text: reply.text, from: reply.from });
    onConsumeReply();
    requestAnimationFrame(() => textRef.current?.focus());
  }, [reply, onConsumeReply]);

  // A message the host refused comes back to the field, above anything typed since, with its images if it had any
  // (a new topic's first message) as far as there is room.
  useEffect(
    () =>
      session.onUnsent(conversation, (text, back) => {
        setDraft(previous => mergeDraft(text, previous));
        const kept = back.slice(0, Math.max(0, MAX_IMAGES - takenImages.current));
        if (kept.length === 0) return;
        takenImages.current += kept.length;
        setImages(list => [...list, ...kept.map(image => ({ ...image, id: nextId.current++ }))]);
      }),
    [session, conversation],
  );

  const { stop: stoppable } = composerGate(chat.turn);
  // The host takes MAX_INPUT characters at most; a longer draft is stopped here, with a count to say by how much.
  const length = withQuote(draft, quote).length;
  const tooLong = length > MAX_INPUT;
  const hasContent = Boolean(draft.trim()) || images.length > 0 || files.length > 0;
  const hasDraft = hasContent || preparing > 0;
  const canSend = !blocked && !tooLong && preparing === 0 && !sending && hasContent;

  // Supported pictures go the image way (resized, shown to the model); every other file is a document for the
  // workspace, and a folder goes whole (its pictures stay files in it).
  const add = (picked: File[], folders: PickedFolder[] = []) => {
    // Empty pictures and documents are refused together, with one message for them.
    const empty = picked.filter(file => file.size === 0);
    const usable = picked.filter(file => file.size > 0);
    const pictures = usable.filter(file => IMAGE_TYPES.includes(file.type));
    const fileError = attached.add(
      usable.filter(file => !IMAGE_TYPES.includes(file.type)),
      folders,
    );
    const room = Math.max(0, MAX_IMAGES - takenImages.current);
    for (const file of pictures.slice(0, room)) {
      takenImages.current++;
      // The id is taken now, so the tiles keep the order they were picked in, whichever finishes resizing first.
      const id = nextId.current++;
      setPreparing(count => count + 1);
      prepareImage(file)
        .then(
          image => setImages(list => [...list, { ...image, id }].sort((one, other) => one.id - other.id)),
          (reason: Error) => {
            takenImages.current--;
            showError(reason.message);
          },
        )
        .finally(() => setPreparing(count => count - 1));
    }
    showError(
      (empty.length > 0 && emptyFilesMessage(empty.map(file => file.name))) ||
        (pictures.length > room ? t('You can attach up to {count} images', { count: MAX_IMAGES }) : fileError),
    );
  };
  useEffect(() => {
    dropRef.current = add;
    return () => {
      dropRef.current = null;
    };
  });

  const removeImage = (id: number) => {
    takenImages.current--;
    setImages(list => list.filter(image => image.id !== id));
  };
  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    // Copied text that also carries a picture (spreadsheets, documents) pastes as text.
    const pasted = [...event.clipboardData.files];
    if (pasted.length === 0 || event.clipboardData.types.includes('text/plain')) return;
    event.preventDefault();
    add(pasted);
  };

  /** The message with its images; false when it could not go. */
  const sendNow = (text: string, stop: boolean): boolean => {
    if (!text.trim() && images.length === 0) return true;
    if (
      !session.send(
        conversation,
        text,
        images.map(({ id: _id, ...image }) => image),
        stop && stoppable,
        [],
        link.linksFor(draft),
      )
    )
      return false;
    setDraft('');
    setQuote(undefined);
    setImages([]);
    showError('');
    takenImages.current = 0;
    return true;
  };
  /** stop: Stop and send. Files go up into the Library first, then the message goes with them, words or not; the
   * session does both (session.files.send). False when nothing could be sent. */
  const submit = (stop = false): boolean => {
    const text = withQuote(draft.trim(), quote);
    if (!canSend) return false;
    if (files.length === 0) return sendNow(text, stop);
    sentQuote.current = quote;
    const outgoing = images.map(({ id: _id, ...image }) => image);
    setSending(
      session.files.send(conversation, { draft, text, images: outgoing, files, links: link.linksFor(draft) }, stop),
    );
    return true;
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    submit(event.ctrlKey || event.metaKey);
  };

  return (
    // The composer is the column's full 768px (the messages keep their 24px inset), 16px above the bottom.
    // data-composer: the notices stack just above it (notice-toasts.tsx).
    <div
      data-composer
      className={cn(pageColumn({ width: 'medium', compact }), !compact && 'max-w-[calc(48rem+3rem)]', 'pb-4')}
    >
      {/* One bar at a time: the situation's first, then a refused attachment. */}
      {situation.bar ? (
        <SituationBar kind={situation.bar} onOpenBrowser={onOpenBrowser} />
      ) : (
        error.text && <AttachmentError key={error.seq} text={error.text} onGone={() => showError('')} />
      )}
      <form
        onSubmit={event => {
          event.preventDefault();
          submit();
        }}
      >
        <input
          ref={fileRef}
          type="file"
          multiple
          hidden
          onChange={event => {
            add([...(event.target.files ?? [])]);
            event.target.value = '';
          }}
        />
        {/* A folder pick: every file with its webkitRelativePath, sent as one folder. */}
        <input
          ref={folderRef}
          type="file"
          hidden
          {...{ webkitdirectory: '' }}
          onChange={event => {
            add([], pickedFolders([...(event.target.files ?? [])]));
            event.target.value = '';
          }}
        />
        {/* InputGroup restyled to the composer's pill: one wrapping row (attachments on their own line above), the
          floating surface with no border, no focus ring or border change, and no dimming when a button inside is
          disabled. */}
        <InputGroup
          className={cn(
            'h-auto flex-wrap items-end gap-x-1 rounded-[2rem] border-transparent p-3 has-[>[data-align=block-start]]:flex-row has-[[data-slot=input-group-control]:focus-visible]:border-transparent has-disabled:opacity-100 has-[[data-slot=input-group-control]:focus-visible]:ring-0',
            FLOATING_FILL,
            SOFT_SHADOW,
            'has-disabled:bg-white/76 dark:has-disabled:bg-[rgb(56_56_56/80%)]',
          )}
        >
          {/* Dictating: only the input row (+, field, mic, send) becomes the recording bar, as tall as the field was;
            the quote and attachments above it stay. The field stays mounted (hidden) with its draft and caret. */}
          {dictation.bar}
          {quote && (
            <InputGroupAddon align="block-start" className="cursor-auto p-0 pb-3 font-normal text-foreground">
              <QuoteCard
                quote={quote}
                agent={agentName}
                onDismiss={() => {
                  setQuote(undefined);
                  textRef.current?.focus();
                }}
              />
            </InputGroupAddon>
          )}
          {link.cardLink && (
            <InputGroupAddon align="block-start" className="cursor-auto p-0 pb-3 font-normal text-foreground">
              <ComposerLinkCard
                url={link.cardLink}
                first={!quote}
                onDismiss={() => {
                  link.dismiss();
                  textRef.current?.focus();
                }}
              />
            </InputGroupAddon>
          )}
          {(images.length > 0 || files.length > 0 || preparing > 0) && (
            <InputGroupAddon align="block-start" className="cursor-auto p-0 font-normal text-foreground">
              <AttachmentTray
                images={images}
                files={files}
                preparing={preparing}
                onRemoveImage={removeImage}
                onRemoveFile={attached.remove}
              />
            </InputGroupAddon>
          )}
          <InputGroupAddon
            align="inline-start"
            className={cn('cursor-auto px-0 py-0 has-[>button]:ml-0', dictation.hidden)}
          >
            <AddMenu
              disabled={blocked}
              onFiles={() => fileRef.current?.click()}
              onFolder={() => folderRef.current?.click()}
            />
          </InputGroupAddon>
          {/* field-sizing-content grows the box with its text, up to max-h. */}
          <InputGroupTextarea
            ref={textRef}
            rows={1}
            value={draft}
            onChange={event => setDraft(event.target.value)}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            placeholder={t('Message')}
            aria-label={t('Message')}
            className={cn(
              'max-h-48 min-h-8 px-1 py-1 text-[15px]/6 placeholder:text-[rgb(0_7_17/37%)] md:text-[15px]/6 dark:placeholder:text-[rgb(241_246_255/38%)]',
              dictation.hidden,
            )}
          />
          <InputGroupAddon
            align="inline-end"
            className={cn('cursor-auto gap-1 px-0 py-0 has-[>button]:mr-0', dictation.hidden)}
          >
            {/* Dictation only fills the field, so it works whatever the turn is doing; not while nothing can be sent. */}
            <MicButton available={dictation.available} disabled={blocked} onClick={dictation.onMic} />
            <SendButtons
              hasDraft={hasDraft}
              canSend={canSend}
              canStop={stoppable}
              onStop={() => session.interrupt(conversation)}
            />
          </InputGroupAddon>
        </InputGroup>
        {tooLong && (
          <p className="px-4 pt-1.5 text-right text-caption-1 text-muted-foreground tabular-nums">
            {`${length.toLocaleString(intlLocale())} / ${MAX_INPUT.toLocaleString(intlLocale())}`}
          </p>
        )}
      </form>
    </div>
  );
}

/**
 * The composer's dictation: the words go into the field at the caret (replacing a selection), nothing is sent. Without
 * a model for speech input, the mic opens Settings → AI services. A failure is the failure toast; one Settings → AI
 * services fixes opens it too; stopping without saying anything just ends.
 */
function useComposerDictation(textRef: RefObject<HTMLTextAreaElement | null>, setDraft: (draft: string) => void) {
  const { session } = useServices();
  const openSettings = useContext(PageContext)?.openSettings;
  const available = useAppState(state => micReady(state.services.state));
  const known = useAppState(state => state.services.state !== undefined);
  const open = useAppState(state => state.link === 'open');
  // The host pushes services.state on every change; asked for once if this page has not heard it yet.
  useEffect(() => {
    if (open && !known) session.domains.services.get().catch(() => {});
  }, [session, open, known]);
  const fieldHeight = useRef(0);
  const voice = useDictation({
    onText: useCallback(
      ({ text }: DictationResult) => {
        const field = textRef.current;
        if (!field || !text.trim()) return;
        const { value, caret } = insertDictation(field.value, field.selectionStart, field.selectionEnd, text.trim());
        setDraft(value);
        requestAnimationFrame(() => {
          field.focus();
          field.setSelectionRange(caret, caret);
        });
      },
      [textRef, setDraft],
    ),
    onFail: useCallback(
      (problem: DictationProblem) => {
        if (problem.kind === 'microphone')
          return session.fail(t('Microphone unavailable: {reason}', { reason: problem.reason }));
        if (problem.code === 'no-speech') return;
        session.fail(t("Couldn't transcribe: {reason}", { reason: sttErrorText(problem.code) }));
        if (settingsFix(problem.code)) openSettings?.('services');
      },
      [session, openSettings],
    ),
  });
  const onMic = () => {
    fieldHeight.current = textRef.current?.offsetHeight ?? 0;
    if (available) void voice.start();
    else openSettings?.('services');
  };
  const listening = dictating(voice.state);
  const bar = listening && (
    <DictationBar
      height={fieldHeight.current}
      state={voice.state}
      elapsed={voice.elapsed}
      stream={voice.stream}
      partial={voice.partials ? voice.partial : undefined}
      onCancel={voice.cancel}
      onStop={() => void voice.stop()}
    />
  );
  // The field, + and the buttons hide while the bar shows.
  return { available, onMic, bar, hidden: listening ? 'hidden' : undefined };
}

/** The + : Upload files (pictures among them go as images) or Upload folder. */
function AddMenu({ disabled, onFiles, onFolder }: { disabled: boolean; onFiles(): void; onFolder(): void }) {
  const title = t(
    'Add images, files of any type, or a folder (up to {images} images and {files} files or folders, each file up to {size}; you can also paste or drop them)',
    { images: MAX_IMAGES, files: MAX_FILES, size: sizeLimit(MAX_FILE_BYTES) },
  );
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        disabled={disabled}
        render={
          <InputGroupButton
            size="icon-sm"
            className={composerIcon}
            title={title}
            aria-label={t('Add images, files or a folder')}
          />
        }
      >
        <Plus className="size-4.5" />
      </DropdownMenuTrigger>
      {/* As wide as its longest item: the 32px + would otherwise squeeze "Upload folder" onto two lines. */}
      <DropdownMenuContent side="top" align="start" className="w-auto">
        <DropdownMenuItem onClick={onFiles}>
          <FileUp />
          {t('Upload files')}
        </DropdownMenuItem>
        <DropdownMenuItem onClick={onFolder}>
          <FolderUp />
          {t('Upload folder')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

interface AttachmentTrayProps {
  images: PendingImage[];
  files: PendingFile[];
  preparing: number;
  onRemoveImage(id: number): void;
  onRemoveFile(id: number): void;
}

/** What will go with the message, as tiles: images, documents, and a spinner for each one still being prepared. */
function AttachmentTray({ images, files, preparing, onRemoveImage, onRemoveFile }: AttachmentTrayProps) {
  return (
    <fieldset
      aria-label={t('Attached images and files')}
      className="m-0 flex w-full min-w-0 flex-wrap items-start gap-2 border-0 p-0 pb-3"
    >
      {images.map(image => (
        <ImageTile key={image.id} src={image.thumb} onRemove={() => onRemoveImage(image.id)} />
      ))}
      {files.map(file => (
        <FileTile
          key={file.id}
          name={file.name}
          folder={file.kind === 'folder'}
          title={`${file.name} · ${attachmentLabel(file.name, file.kind, file.members?.length)} · ${formatSize(file.size)}`}
          onRemove={() => onRemoveFile(file.id)}
        />
      ))}
      {Array.from({ length: preparing }, (_, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: placeholders for attachments still being prepared have no identity, only a count
        <PreparingTile key={`preparing-${index}`} />
      ))}
    </fieldset>
  );
}

/**
 * The quoted message inside the composer: a panel 6px in from the pill's edge (its corners follow the
 * pill's), "Replying to …" over the quote on one line, and a plain × that drops it.
 */
function QuoteCard({ quote, agent, onDismiss }: { quote: Quote; agent: string; onDismiss(): void }) {
  const label = quote.from === 'user' ? t('Replying to yourself') : t('Replying to {name}', { name: agent });
  return (
    <div className="-mx-1.5 -mt-1.5 flex w-[calc(100%+0.75rem)] items-center gap-1 rounded-[26px] bg-foreground/6 py-1.5 ps-3 pe-1 text-left">
      <div className="min-w-0 flex-1">
        <p className="truncate font-semibold text-footnote text-foreground">{label}</p>
        <p className="truncate text-[15px] leading-5">{quote.text}</p>
      </div>
      <button
        type="button"
        aria-label={t('Dismiss quote')}
        title={t('Dismiss quote')}
        onClick={onDismiss}
        className="grid size-8 shrink-0 place-items-center text-foreground hover:opacity-70"
      >
        <X className="size-4.5" />
      </button>
    </div>
  );
}

interface SendButtonsProps {
  /** Text or an image is there: without one the composer shows no Send, only +. */
  hasDraft: boolean;
  canSend: boolean;
  canStop: boolean;
  onStop(): void;
}

/**
 * Send once there is a draft (nothing while the field is empty), whether or not the agent works; Stop beside it while
 * the turn can be stopped.
 */
export function SendButtons({ hasDraft, canSend, canStop, onStop }: SendButtonsProps) {
  return (
    <>
      {canStop && (
        <InputGroupButton
          variant="default"
          size="icon-sm"
          className="size-8 rounded-full bg-foreground text-background hover:bg-foreground/80"
          aria-label={t('Stop')}
          title={t('Stop')}
          onClick={onStop}
        >
          <Square className="fill-current" />
        </InputGroupButton>
      )}
      {hasDraft && (
        <InputGroupButton
          type="submit"
          variant="default"
          size="icon-sm"
          className="size-8 rounded-full"
          aria-label={t('Send')}
          title={canStop ? t('Send into the running task (Ctrl+Enter: stop it and send)') : undefined}
          disabled={!canSend}
        >
          <ArrowUp className="size-4.5" />
        </InputGroupButton>
      )}
    </>
  );
}
