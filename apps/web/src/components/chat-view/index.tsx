import { MAIN } from '@mose/protocol';
import { ArrowLeft, Monitor, PanelLeft, PanelRight, Phone } from 'lucide-react';
import { type DragEvent, useCallback, useRef, useState } from 'react';
import { AgentAvatar } from '@/components/agent-avatar.tsx';
import { PageFrame } from '@/components/page-layout.tsx';
import { type Status, StatusLine, useStatus } from '@/components/status-line.tsx';
import { Button } from '@/components/ui/button';
import { useSidebar } from '@/components/ui/sidebar';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { callPreview, useCallPreview } from '@/lib/call/preview.ts';
import { droppedItems } from '@/lib/chat/attachments.ts';
import { turnCaption } from '@/lib/chat/turn.ts';
import { useAppState, useConversation, useCurrent, useServices } from '@/lib/connection/context.ts';
import { NEW_TOPIC } from '@/lib/connection/conversations.ts';
import { FLOATING_CONTROL, SOFT_SHADOW } from '@/lib/floating.ts';
import { t } from '@/lib/i18n.ts';
import { cn } from '@/lib/utils';
import { ChatsButton, HintDot, useListHint } from './chats-button.tsx';
import { Composer, type DropTarget } from './composer.tsx';
import { Messages } from './messages.tsx';
import type { ReplyDraft, ReplyFrom } from './reply.ts';

/** The agent panel as the chat's toggles see it: open or not, and the way to open or fold it from one of them. */
export interface PanelToggle {
  open: boolean;
  /** `from` is the toggle used: opening focuses the panel's close button, and closing it brings focus back here. */
  toggle(from: HTMLElement): void;
}

/** The id of the agent panel (its column or sheet), for the toggles' aria-controls. */
export const AGENT_PANEL_ID = 'agent-panel';

interface ChatViewProps {
  compact: boolean;
  browserOpen: boolean;
  onOpenBrowser(): void;
  panel: PanelToggle;
}

/**
 * The open conversation (main, a side chat, or a new side chat not yet sent): floating controls, the messages with
 * their step groups and browser cards, then the composer.
 */
export function ChatView({ compact, browserOpen, onOpenBrowser, panel }: ChatViewProps) {
  const chat = useConversation();
  const heading = useHeading();
  const [reply, setReply] = useState<ReplyDraft>();
  const consumeReply = useCallback(() => setReply(undefined), []);

  // Images, documents and folders dropped anywhere on the conversation go to the composer.
  const dropRef: DropTarget = useRef(null);
  const [dragging, setDragging] = useState(false);
  const carriesFiles = (event: DragEvent) => event.dataTransfer.types.includes('Files') && dropRef.current !== null;
  const onDragOver = (event: DragEvent) => {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    setDragging(true);
  };
  const onDragLeave = (event: DragEvent) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
  };
  const onDrop = (event: DragEvent) => {
    setDragging(false);
    if (!carriesFiles(event)) return;
    event.preventDefault();
    // A dropped folder is walked first; its entries are taken before the drop event returns.
    void droppedItems(event.dataTransfer).then(
      ({ files, folders }) => dropRef.current?.(files, folders),
      // A folder the browser could not read (permissions, files gone meanwhile) adds nothing.
      () => {},
    );
  };

  return (
    <PageFrame
      label={t('Chat')}
      compact={compact}
      className="relative"
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {dragging && (
        <div className="pointer-events-none absolute inset-2 z-20 grid place-items-center rounded-2xl border-2 border-primary border-dashed bg-background/80 font-medium text-subheadline">
          {t('Drop to add images, files or folders')}
        </div>
      )}
      <h1 className="sr-only">{heading}</h1>
      <FloatingControls browserOpen={browserOpen} onOpenBrowser={onOpenBrowser} panel={panel} />
      <Messages
        chat={chat}
        compact={compact}
        onOpenBrowser={onOpenBrowser}
        onReply={(text: string, from: ReplyFrom) => setReply({ text, from, id: Date.now() })}
      />
      <Composer
        compact={compact}
        dropRef={dropRef}
        onOpenBrowser={onOpenBrowser}
        reply={reply}
        onConsumeReply={consumeReply}
      />
    </PageFrame>
  );
}

/** The open conversation's name, for the page's heading. */
function useHeading(): string {
  const current = useCurrent();
  const title = useAppState(state => state.topics.find(topic => topic.id === current)?.title);
  if (current === MAIN) return t('Main chat');
  if (current === NEW_TOPIC) return t('New side chat');
  return title ?? t('Side chat');
}

/** Browser: 36px tall, 10px in, the icon's 24px slot, 2px to the label, 14px after it. */
const HEADER_BUTTON = 'pointer-events-auto h-9 gap-0.5 rounded-full border-0 ps-2.5 pe-3.5';
/** On a phone Browser is its icon alone, so it and the panel button stay clear of the avatar at the centre. */
const HEADER_BUTTON_PHONE = 'max-sm:w-9 max-sm:justify-center max-sm:px-0';
/** The 15px icon centered in its 24px slot. */
const HEADER_ICON = 'mx-[4.5px] size-[15px]';

/** The panel toggles' label, the same on both. */
const panelLabel = (open: boolean) => (open ? t('Close agent panel') : t('Open agent panel'));

interface FloatingControlsProps {
  browserOpen: boolean;
  onOpenBrowser(): void;
  panel: PanelToggle;
}

/**
 * No header bar: the conversation fades out under these. The agent's avatar and name wait at the top centre and
 * open or fold the agent panel, as does the panel button at the top right.
 */
function FloatingControls({ browserOpen, onOpenBrowser, panel }: FloatingControlsProps) {
  const { session } = useServices();
  const agentName = useAppState(state => state.agentName);
  const holder = useAppState(state => state.holder);
  const current = useCurrent();
  const { turn } = useConversation();
  const left = useSidebar();
  const status = useStatus();
  const hint = useListHint();

  return (
    <>
      <div className="pointer-events-none absolute inset-x-0 top-0 z-10 flex items-start gap-1 p-3">
        {/* The folded list comes back from here; a phone opens it as a sheet. */}
        <ChatsButton />
        {left.isMobile && (
          <Button
            variant="ghost"
            size="icon"
            className="pointer-events-auto rounded-full text-muted-foreground"
            aria-label={
              hint === 'waiting'
                ? t('Open menu, needs you')
                : hint === 'unread'
                  ? t('Open menu, unread messages')
                  : t('Open menu')
            }
            title={t('Menu')}
            onClick={left.toggleSidebar}
          >
            <span className="relative">
              <PanelLeft />
              <HintDot hint={hint} />
            </span>
          </Button>
        )}
        {current !== MAIN && (
          <Button
            variant="ghost"
            size="icon"
            className="pointer-events-auto rounded-full text-muted-foreground"
            aria-label={t('Back to main chat')}
            title={t('Back to main chat')}
            onClick={() => session.open(MAIN)}
          >
            <ArrowLeft />
          </Button>
        )}
        <span className="flex-1" />
        <CallButton />
        {!browserOpen && (
          <Button
            variant="secondary"
            className={cn(HEADER_BUTTON, HEADER_BUTTON_PHONE, FLOATING_CONTROL)}
            title={t('Browser')}
            onClick={onOpenBrowser}
          >
            <Monitor className={HEADER_ICON} />
            <span className="max-sm:sr-only">{t('Browser')}</span>
            {holder === 'user' && (
              // biome-ignore lint/a11y/useAriaPropsSupportedByRole: the status dot label is not announced without a role; adding one changes the accessibility tree
              <span
                className="size-1.5 rounded-full bg-warning max-sm:absolute max-sm:top-1.5 max-sm:right-1.5"
                aria-label={t('You are controlling the browser')}
              />
            )}
          </Button>
        )}
        <PanelButton panel={panel} />
      </div>
      <AgentButton name={agentName} caption={turnCaption(turn)} status={status} panel={panel} />
    </>
  );
}

/**
 * Call, beside Browser: opens the call card. Calls are not built yet, so the card is a preview (lib/call/preview.ts)
 * and the tooltip says so. Hidden while the card is open.
 */
function CallButton() {
  const { open } = useCallPreview();
  if (open) return null;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="secondary"
            className={cn(HEADER_BUTTON, HEADER_BUTTON_PHONE, FLOATING_CONTROL)}
            aria-label={t('Call (coming soon)')}
            onClick={() => callPreview.open()}
          />
        }
      >
        <Phone className={HEADER_ICON} />
        <span className="max-sm:sr-only">{t('Call')}</span>
      </TooltipTrigger>
      <TooltipContent side="bottom">{t('Calls are coming soon')}</TooltipContent>
    </Tooltip>
  );
}

/** The panel button at the top right, beside Browser: an icon with its label as a tooltip. */
export function PanelButton({ panel }: { panel: PanelToggle }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="secondary"
            size="icon"
            className={cn('pointer-events-auto size-9 rounded-full border-0', FLOATING_CONTROL)}
            aria-label={panelLabel(panel.open)}
            aria-expanded={panel.open}
            aria-controls={AGENT_PANEL_ID}
            onClick={event => panel.toggle(event.currentTarget)}
          />
        }
      >
        <PanelRight className="size-[15px]" />
      </TooltipTrigger>
      <TooltipContent side="bottom">{panelLabel(panel.open)}</TooltipContent>
    </Tooltip>
  );
}

interface AgentButtonProps {
  name: string;
  caption?: string | undefined;
  status?: Status | undefined;
  panel: PanelToggle;
}

/**
 * The agent's avatar and name at the top centre: one button that opens and folds the panel, with a ring on hover and
 * on keyboard focus. Its label replaces its text for a screen reader, so what the agent is doing is announced by a
 * live region beside it.
 */
export function AgentButton({ name, caption, status, panel }: AgentButtonProps) {
  return (
    <>
      <button
        type="button"
        aria-label={panelLabel(panel.open)}
        aria-expanded={panel.open}
        aria-controls={AGENT_PANEL_ID}
        title={panelLabel(panel.open)}
        onClick={event => panel.toggle(event.currentTarget)}
        className="group/agent absolute top-3 left-1/2 z-10 flex -translate-x-1/2 cursor-pointer flex-col items-center gap-1 rounded-[20px] outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
      >
        <AgentAvatar
          className="size-14 ring-ring/40 transition-shadow group-hover/agent:ring-[3px]"
          iconClassName="size-7"
        />
        <AgentNamePill name={name} caption={caption} status={status} live={false} />
      </button>
      <span role="status" className="sr-only">
        {status?.text ?? caption ?? ''}
      </span>
    </>
  );
}

/**
 * The agent's name under its avatar, with a caption inside the same pill: the status line while the link has a status
 * (connecting, unreachable), else what the agent is doing (Thinking…, Opening the page…). Nothing while there is
 * nothing to say.
 */
export function AgentNamePill({
  name,
  caption,
  status,
  live = true,
}: {
  name: string;
  caption?: string | undefined;
  status?: Status | undefined;
  /** Announce the caption's changes (off where a live region elsewhere does). */
  live?: boolean;
}) {
  return (
    <span
      className={cn(
        // The floating name pill: the popover layer with its soft shadow, a step apart from the bubbles under it.
        '-mt-2 flex max-w-80 flex-col items-center bg-popover px-2.5 py-1.5 text-popover-foreground',
        SOFT_SHADOW,
        'rounded-[18px]',
      )}
    >
      <span className="font-medium text-footnote">{name}</span>
      {status ? (
        <StatusLine {...status} live={live} className="max-w-full text-caption-2 text-muted-foreground" />
      ) : (
        caption && (
          <span role={live ? 'status' : undefined} className="max-w-full truncate text-caption-2 text-muted-foreground">
            {caption}
          </span>
        )
      )}
    </span>
  );
}
