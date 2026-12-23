import { type ChatItem, MAIN } from '@mose/protocol';
import { type ComponentProps, Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BrowserCard } from '@/components/browser-card.tsx';
import { DocCard } from '@/components/doc-card.tsx';
import { pageColumn } from '@/components/page-layout.tsx';
import { RequestCard } from '@/components/request-card.tsx';
import { Button } from '@/components/ui/button';
import { Marker, MarkerContent } from '@/components/ui/marker';
import {
  MessageScroller,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
  useMessageScroller,
  useMessageScrollerScrollable,
} from '@/components/ui/message-scroller';
import { messageSeparators, messageTimeLabel } from '@/lib/chat/message-time.ts';
import { parseReply, replySource } from '@/lib/chat/reply-quote.ts';
import { conversationEntries, type Entry } from '@/lib/chat/stream.ts';
import { liveSteps, streamingId, typingShown } from '@/lib/chat/turn.ts';
import type { ChatState } from '@/lib/connection/chat-slice.ts';
import { useAppState, useCurrent, useServices } from '@/lib/connection/context.ts';
import { NEW_TOPIC } from '@/lib/connection/conversations.ts';
import { t } from '@/lib/i18n.ts';
import { cn } from '@/lib/utils';
import { AgentMessage } from './agent-message.tsx';
import { entryId, LatestButton } from './latest-button.tsx';
import type { ReplyFrom } from './reply.ts';
import { ReminderCard, RunHeader } from './schedule-cards.tsx';
import { REPLY_GLOW_MS, UserMessage } from './user-message.tsx';

/** How close to the top (px) the reader scrolls before the older page is asked for. */
const NEAR_TOP = 600;

interface MessagesProps {
  chat: ChatState;
  compact: boolean;
  onOpenBrowser(): void;
  /** from: whose message is quoted, for the composer's "Replying to …". */
  onReply(text: string, from: ReplyFrom): void;
}

/**
 * The conversation, pinned to its newest message until the reader scrolls up. Older history is paged in near the top
 * without moving what the reader is looking at; a time line marks long gaps.
 */
export function Messages({ chat, compact, onOpenBrowser, onReply }: MessagesProps) {
  const { session } = useServices();
  const holder = useAppState(state => state.holder);
  const conversation = useCurrent();
  const turn = chat.turn;
  const streaming = streamingId(turn, chat.items);
  // A reply shows once it has text; what the agent is doing meanwhile is the caption under its name, at the top.
  const entries = useMemo(
    () =>
      conversationEntries(chat.items).filter(
        entry => entry.type !== 'message' || entry.item.kind !== 'agent' || Boolean(entry.item.text),
      ),
    [chat.items],
  );
  const separators = useMemo(() => messageSeparators(chat.items), [chat.items]);
  const newestBrowser = entries.findLastIndex(entry => entry.type === 'steps' && entry.browser);
  const typing = typingShown(turn, chat.items);
  const { keyOf, typingKey } = useTypingKeys(entries, streaming);
  // The message a reply's quote jumped to, which glows a moment; the rows shown, which a quote can jump to.
  const [glow, setGlow] = useState<string>();
  const glowTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const onGlow = useCallback((id: string) => {
    clearTimeout(glowTimer.current);
    setGlow(id);
    glowTimer.current = setTimeout(() => setGlow(undefined), REPLY_GLOW_MS);
  }, []);
  useEffect(() => () => clearTimeout(glowTimer.current), []);
  const shownIds = useMemo(() => new Set(entries.map(entryId)), [entries]);

  if (entries.length === 0 && !typing) return <EmptyConversation loaded={chat.loaded} />;

  /** One row: the time line when one falls before it, then its entry. The typing dots have neither id nor time. */
  const row = (
    key: string,
    entry: Entry,
    { id, at, live, streaming }: { id?: string; at?: string | undefined; live: boolean; streaming: boolean },
  ) => (
    <Fragment key={key}>
      {at && (
        <MessageScrollerItem>
          {/* The time line: 21px under the message above it and 36px over the next. */}
          <Marker className="justify-center pt-[5px] pb-[19px] text-caption-1">
            <MarkerContent>
              <time dateTime={at}>{messageTimeLabel(at)}</time>
            </MarkerContent>
          </Marker>
        </MessageScrollerItem>
      )}
      <MessageScrollerItem {...(id ? { messageId: id } : {})}>
        <ChatEntry
          entry={entry}
          live={live}
          streaming={streaming}
          items={chat.items}
          shownIds={shownIds}
          glowing={id !== undefined && glow === id}
          onGlow={onGlow}
          onOpenBrowser={onOpenBrowser}
          onReply={onReply}
        />
      </MessageScrollerItem>
    </Fragment>
  );

  return (
    // autoScroll follows new output.
    <MessageScrollerProvider autoScroll>
      <MessageScroller className="flex-1">
        {chat.loadingOlder && (
          <div role="status" className="pointer-events-none absolute inset-x-0 top-16 z-10 flex justify-center">
            <span className="rounded-full border bg-background/90 px-3 py-1 text-caption-1 text-muted-foreground shadow-sm">
              {t('Loading earlier messages…')}
            </span>
          </div>
        )}
        {/* Messages fade out over the top 112px, under the header. */}
        <FollowingViewport
          aria-label={t('Conversation')}
          className="[mask-image:linear-gradient(to_bottom,transparent,black_7rem)]"
          onScroll={event => {
            if (event.currentTarget.scrollTop < NEAR_TOP && chat.more) void session.loadOlder(conversation);
          }}
        >
          {/* Spacing: the first message 72px from the top, the last 33px above the composer. */}
          <MessageScrollerContent className={cn(pageColumn({ width: 'medium', compact }), 'gap-4 pt-[72px] pb-[33px]')}>
            {/* One list with the typing dots last, keyed like the reply they become (useTypingKeys): React then keeps
                the bubble, and only its content changes. */}
            {[
              ...entries.map((entry, index) => {
                const id = entryId(entry);
                return row(keyOf(id), entry, {
                  id,
                  at: separators.get(id),
                  live:
                    entry.type === 'steps' &&
                    entry.browser &&
                    liveSteps(turn, entry.items, index === newestBrowser, holder === 'agent'),
                  streaming: entry.type === 'message' && entry.item.id === streaming,
                });
              }),
              typing && row(typingKey, TYPING_ENTRY, { live: false, streaming: true }),
            ]}
          </MessageScrollerContent>
        </FollowingViewport>
        <LatestButton entries={entries} />
        <ToLatestOnSend entries={entries} />
        <FillWithOlder more={chat.more} count={chat.items.length} />
      </MessageScroller>
    </MessageScrollerProvider>
  );
}

/** The typing dots' row: an agent message with no words yet, which AgentMessage draws as the dots. */
const TYPING_ENTRY: Entry = { type: 'message', item: { id: 'typing', kind: 'agent', text: '', done: false } };

/**
 * React keys that let the typing dots become the reply in one motion: the dots' row is keyed `typing:N`, and the reply
 * that streams at the bottom takes that key for good. React then keeps the one bubble, and only what is inside it
 * changes, from the dots to the words, with no fade and no jump. The next dots get `typing:N+1`.
 */
function useTypingKeys(entries: readonly Entry[], streaming: string | undefined) {
  const taken = useRef(new Map<string, string>());
  const next = useRef(0);
  const last = entries.at(-1);
  // Idempotent, so a render React repeats or drops changes nothing: a reply takes a key once and keeps it.
  if (streaming && last?.type === 'message' && last.item.id === streaming && !taken.current.has(streaming))
    taken.current.set(streaming, `typing:${next.current++}`);
  const keys = taken.current;
  return { keyOf: (id: string) => keys.get(id) ?? id, typingKey: `typing:${next.current}` };
}

/** Within the scroller's edge threshold (8px) of the bottom. */
const atBottom = (viewport: HTMLElement) => viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 8;

/**
 * The scroller stops following new output on any wheel or touch, even one at the bottom that moves nothing, and only
 * an actual scroll brings following back. So a wheel down or a touch that ends at the bottom follows again.
 */
function FollowingViewport({ onWheel, onTouchEnd, ...props }: ComponentProps<typeof MessageScrollerViewport>) {
  const { scrollToEnd } = useMessageScroller();
  return (
    <MessageScrollerViewport
      {...props}
      onWheel={event => {
        onWheel?.(event);
        if (event.deltaY >= 0 && atBottom(event.currentTarget)) scrollToEnd({ behavior: 'auto' });
      }}
      onTouchEnd={event => {
        onTouchEnd?.(event);
        if (atBottom(event.currentTarget)) scrollToEnd({ behavior: 'auto' });
      }}
    />
  );
}

/**
 * Whether the rows just changed by the user's own new message: the newest user message is one not seen before, and it
 * is the last row. `seen` is the newest user message before the change. Rows that only went away (a quiet scheduled
 * run the host dropped with a fresh chat.reset) can leave an older message of the user's last; that is no jump.
 */
export function sentJump(
  seen: string | undefined,
  entries: readonly Entry[],
): { newest: string | undefined; jump: boolean } {
  const newest = entries.findLast(entry => entry.type === 'message' && entry.item.kind === 'user');
  const id = newest?.type === 'message' ? newest.item.id : undefined;
  return { newest: id, jump: id !== undefined && id !== seen && entries.at(-1) === newest };
}

/** The user's own new message always brings the view to the end, wherever they had scrolled to. */
function ToLatestOnSend({ entries }: { entries: readonly Entry[] }) {
  const { scrollToEnd } = useMessageScroller();
  const seen = useRef(sentJump(undefined, entries).newest);
  useEffect(() => {
    const { newest, jump } = sentJump(seen.current, entries);
    seen.current = newest;
    if (jump) scrollToEnd({ behavior: 'auto' });
  }, [entries, scrollToEnd]);
  return null;
}

/** A conversation too short to scroll, or scrolled all the way up, asks for older history until it fills the view. */
function FillWithOlder({ more, count }: { more: boolean; count: number }) {
  const { session } = useServices();
  const conversation = useCurrent();
  const { start: canScrollUp } = useMessageScrollerScrollable();
  // biome-ignore lint/correctness/useExhaustiveDependencies: count re-checks after each page lands, in case it still does not fill
  useEffect(() => {
    if (more && !canScrollUp) void session.loadOlder(conversation);
  }, [session, conversation, more, canScrollUp, count]);
  return null;
}

/** Nothing to show yet: main's invitation, the empty topic's, a topic still loading, or one that did not load. */
function EmptyConversation({ loaded }: { loaded: boolean }) {
  const { session } = useServices();
  const conversation = useCurrent();
  const creating = useAppState(state => state.creatingTopic);
  const failed = useAppState(state => state.failedLoads[conversation]);
  const online = useAppState(state => state.link === 'open');
  if (failed !== undefined && !loaded)
    return (
      <div className="grid min-h-0 flex-1 place-items-center px-6 text-center">
        <div>
          <p className="text-muted-foreground">{failed || t('This side chat could not be loaded.')}</p>
          <Button
            variant="outline"
            size="sm"
            className="mt-3 rounded-full"
            disabled={!online}
            onClick={() => session.open(conversation)}
          >
            {t('Try again')}
          </Button>
        </div>
      </div>
    );
  let title = '';
  let hint = t('Loading…');
  if (conversation === MAIN) {
    title = t('What would you like to do?');
    hint = t('Tell me what you need. You can open the browser and take over at any time.');
  } else if (conversation === NEW_TOPIC) {
    title = t('New side chat');
    hint = creating
      ? t('Starting the side chat…')
      : t('A side chat keeps its own history, apart from the main chat. Say what it is for.');
  } else if (loaded) hint = '';
  return (
    <div className="grid min-h-0 flex-1 place-items-center px-6 text-center">
      <div>
        {title && <div className="font-semibold text-title-3">{title}</div>}
        {hint && <p className="mt-2 text-muted-foreground">{hint}</p>}
      </div>
    </div>
  );
}

interface ChatEntryProps {
  entry: Entry;
  live: boolean;
  streaming: boolean;
  /** The conversation's items and the ids of the rows shown: where a reply's quote can jump to. */
  items: readonly ChatItem[];
  shownIds: ReadonlySet<string>;
  /** Just jumped to from a reply's quote: the bubble glows a moment. */
  glowing: boolean;
  onGlow(id: string): void;
  onOpenBrowser(): void;
  onReply(text: string, from: ReplyFrom): void;
}

/** One row: the browser card for a run of steps that used the browser, or the message, notice, window divider, reminder card,
 * scheduled run's header or request card for an item. */
function ChatEntry({
  entry,
  live,
  streaming,
  items,
  shownIds,
  glowing,
  onGlow,
  onOpenBrowser,
  onReply,
}: ChatEntryProps) {
  const conversation = useCurrent();
  if (entry.type === 'steps') {
    return (
      <BrowserCard
        items={entry.items}
        notes={entry.notes.map(note => note.text)}
        live={live}
        onOpen={onOpenBrowser}
        onReply={text => onReply(text, 'agent')}
      />
    );
  }
  const { item } = entry;
  switch (item.kind) {
    case 'user': {
      // A reply: whom it answered (the user, when the message quoted is theirs) and where its quote jumps to.
      const reply = parseReply(item.text);
      const source = reply && replySource(reply.quote, items, item.id);
      return (
        <UserMessage
          item={item}
          reply={reply}
          own={source?.kind === 'user'}
          jumpTo={source && shownIds.has(source.id) ? source.id : undefined}
          glowing={glowing}
          onGlow={onGlow}
          onReply={text => onReply(text, 'user')}
        />
      );
    }
    case 'agent':
      return (
        <AgentMessage item={item} streaming={streaming} glowing={glowing} onReply={text => onReply(text, 'agent')} />
      );
    case 'notice':
      return (
        <Marker className="justify-center text-center text-caption-1">
          <MarkerContent className="whitespace-pre-wrap">{item.text}</MarkerContent>
        </Marker>
      );
    case 'reminder':
      return <ReminderCard item={item} />;
    case 'run':
      return <RunHeader item={item} />;
    case 'request':
      return <RequestCard item={item} conversation={conversation} />;
    case 'doc':
      return <DocCard item={item} />;
  }
}
