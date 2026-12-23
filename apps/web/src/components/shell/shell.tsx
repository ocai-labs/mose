import { type CSSProperties, type RefObject, useEffect, useRef, useState } from 'react';
import { AgentPanel } from '@/components/agent-panel/index.tsx';
import { BrowserPanel } from '@/components/browser-panel.tsx';
import { AGENT_PANEL_ID, ChatView } from '@/components/chat-view/index.tsx';
import { LibraryNav } from '@/components/library-page/nav.tsx';
import { type PageId, pageById } from '@/components/pages.tsx';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet';
import { Sidebar, SidebarHeader, SidebarInset, SidebarProvider, useSidebar } from '@/components/ui/sidebar';
import { useMinWidth } from '@/hooks/use-min-width.ts';
import { useIsMobile } from '@/hooks/use-mobile.ts';
import { usePage } from '@/hooks/use-page.ts';
import { useAppState, useCurrent, useServices } from '@/lib/connection/context.ts';
import { t } from '@/lib/i18n.ts';
import { type Layout, layoutFor } from '@/lib/layout.ts';
import { ConversationList } from './conversation-list.tsx';
import { MobileRail, Rail, type RailActions } from './rail.tsx';
import { ListEdge, ResizeEdge, SPLIT_SIDE, sidebarWidth, useListWidth, useSplitWidth } from './resize-edge.tsx';

/** Below this width the conversation list starts folded (the chat keeps its room); the Chats pill opens it. */
const LIST_OPEN_MIN = 1200;
/** Below this width the agent panel starts folded; the agent's avatar over the chat (or the panel button) opens it. */
const PANEL_OPEN_MIN = 1280;
/** Above this width the list and the agent panel both fit beside the chat; below it opening one folds the other. */
const BOTH_FIT_MIN = 1000;

interface ShellProps {
  page: PageId;
  /** The main area (the page, and the browser beside it), where the failure toast finds the chat. */
  column: RefObject<HTMLDivElement | null>;
  onSettings(): void;
}

/**
 * The app's slots, left to right: Rail | Side | Main | Browser | Panel; what goes in each comes from layoutFor(page).
 * Side is the conversation list on the Chat page, the Library's navigation on the Library. Opening the browser turns
 * Main into a split view (the page in a narrow column beside it, resizable, which can fold away) and folds Side and
 * the agent panel; closing it brings the list back as it was. On a phone the agent panel is a sheet from the right.
 */
export function Shell({ page, column, onSettings }: ShellProps) {
  const layout = layoutFor({ page });
  const wide = useMinWidth(LIST_OPEN_MIN);
  const widePanel = useMinWidth(PANEL_OPEN_MIN);
  const bothFit = useMinWidth(BOTH_FIT_MIN);
  const [listOpen, setListOpenState] = useState(wide);
  const [panelOpen, setPanelOpenState] = useState(widePanel);
  const [listWidth, setListWidth] = useListWidth();
  const [browserOpen, setBrowserOpenState] = useState(false);
  const { session } = useServices();
  const userHolds = useAppState(state => state.holder === 'user');
  const listBeforeBrowser = useRef(listOpen);
  // Crossing a breakpoint resets that side; between crossings the user's own toggles stay. While the browser is open
  // neither opens beside it: the list comes back when the browser closes if it was wide enough meanwhile.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a crossing resets the list, not the browser opening
  useEffect(() => {
    if (browserOpen) listBeforeBrowser.current = wide;
    else setListOpenState(wide);
  }, [wide]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a crossing resets the panel, not the browser opening
  useEffect(() => setPanelOpenState(widePanel && !browserOpen), [widePanel]);

  // The main area narrows to make room; only on a narrow window does opening one column fold the other.
  const setListOpen = (open: boolean) => {
    setListOpenState(open);
    if (open && !bothFit) setPanelOpenState(false);
  };
  const setBrowserOpen = (open: boolean) => {
    if (open === browserOpen) return;
    if (open) {
      listBeforeBrowser.current = listOpen;
      setListOpenState(false);
      setPanelOpenState(false);
    } else {
      setListOpenState(listBeforeBrowser.current && (bothFit || !panelOpen));
      // Without the view the user cannot use the browser they hold, and the agent would wait paused for a Done button
      // that is gone: closing the view hands it back.
      if (userHolds) session.release();
    }
    setBrowserOpenState(open);
  };
  const setPanelOpen = (open: boolean) => {
    if (open) setBrowserOpen(false);
    setPanelOpenState(open);
    if (open && !bothFit) setListOpenState(false);
  };
  const panel = usePanelFocus(panelOpen, setPanelOpen);
  const actions: RailActions = {
    browserOpen,
    onChat: () => setBrowserOpen(false),
    onBrowser: () => setBrowserOpen(!browserOpen),
    onSettings,
  };
  // The conversation list as the user left it; the Library's navigation always, except beside the browser.
  const sideOpen = layout.side === 'conversations' ? listOpen : layout.side === 'library' && !browserOpen;
  return (
    <SidebarProvider
      open={sideOpen}
      // Only the conversation list opens and closes (the provider's Ctrl+B calls this on every page).
      onOpenChange={open => layout.side === 'conversations' && setListOpen(open)}
      className="h-svh min-h-0 overflow-hidden"
      style={{ '--sidebar-width': sidebarWidth(listWidth), '--sidebar-width-icon': '4.5rem' } as CSSProperties}
    >
      <LeftColumns layout={layout} actions={actions} listWidth={listWidth} onListWidth={setListWidth} />
      <Main
        layout={layout}
        page={page}
        column={column}
        browserOpen={browserOpen}
        setBrowserOpen={setBrowserOpen}
        panel={panel}
      />
    </SidebarProvider>
  );
}

interface LeftColumnsProps {
  layout: Layout;
  actions: RailActions;
  listWidth: number;
  onListWidth(width: number): void;
}

/**
 * Rail and Side (shadcn sidebar-09 layout): folding Side leaves only the rail. On phones the whole thing is a sheet
 * opened from the page's top left, with the rail as a row above the conversation list (the Library's navigation there).
 */
function LeftColumns({ layout, actions, listWidth, onListWidth }: LeftColumnsProps) {
  const { isMobile, setOpenMobile } = useSidebar();
  const { session } = useServices();
  const { openSearch } = usePage();
  if (isMobile)
    return (
      <Sidebar>
        <SidebarHeader className="flex-row gap-2 border-b p-3">
          <MobileRail {...actions} onPicked={() => setOpenMobile(false)} />
        </SidebarHeader>
        {layout.side === 'library' ? (
          <LibraryNav onPicked={() => setOpenMobile(false)} />
        ) : (
          <ConversationList
            onOpen={conversation => {
              setOpenMobile(false);
              session.open(conversation);
            }}
            onSearch={() => {
              setOpenMobile(false);
              openSearch();
            }}
          />
        )}
      </Sidebar>
    );
  return (
    <Sidebar
      collapsible="icon"
      instant
      className={
        // The open list: rail and list are one panel on the page color (gray-900 in dark) with a wide shadow and no
        // line on its right; folded, the rail is the page itself with a line beside it.
        'overflow-hidden *:data-[sidebar=sidebar]:flex-row group-data-[state=expanded]:border-r-0 group-data-[state=expanded]:shadow-[0_6px_16px_rgb(17_17_18/16%),0_8px_32px_rgb(17_17_18/12%)] dark:*:data-[sidebar=sidebar]:group-data-[state=expanded]:bg-popover'
      }
    >
      {/* The rail's line divides it from Side; folded, the container's own line is the edge, so it goes. */}
      <Sidebar
        collapsible="none"
        className="w-[calc(var(--sidebar-width-icon)+1px)]! shrink-0 border-r bg-transparent group-data-[collapsible=icon]:border-r-0"
      >
        <Rail {...actions} />
      </Sidebar>
      <Sidebar
        collapsible="none"
        className="w-[calc(var(--sidebar-width)-var(--sidebar-width-icon)-1px)]! shrink-0 bg-transparent"
      >
        {layout.side === 'library' ? (
          <LibraryNav />
        ) : (
          <ConversationList onOpen={conversation => session.open(conversation)} onSearch={openSearch} />
        )}
      </Sidebar>
      {layout.side === 'conversations' && <ListEdge width={listWidth} onWidth={onListWidth} />}
    </Sidebar>
  );
}

/** Whether the agent panel is open, and the ways to open or fold it. */
interface PanelSlot {
  open: boolean;
  /** From a toggle over the chat (chat-view's PanelToggle): opening it focuses the close button. */
  toggle(from: HTMLElement): void;
  /** From inside (its close button, Escape or a row on a phone): focus goes back to the toggle that opened it. */
  close(): void;
  /** The panel's close button. */
  closeRef: RefObject<HTMLButtonElement | null>;
  /** The toggle to focus once it closes: the one that opened it, or another if that one is gone (a new chat view). */
  returnTo(): HTMLElement | null;
}

/** The toggle that opened the panel, or another one if it is gone (the chat view was replaced meanwhile). */
const toggleFor = (opener: HTMLElement | null) =>
  opener?.isConnected ? opener : document.querySelector<HTMLElement>(`[aria-controls="${AGENT_PANEL_ID}"]`);

/**
 * The panel's keyboard focus: a toggle that opens it moves focus to the panel's close button, and closing the panel
 * from inside brings focus back to that toggle. Opening or folding it otherwise (a breakpoint, the browser) leaves
 * focus alone.
 */
function usePanelFocus(open: boolean, setOpen: (open: boolean) => void): PanelSlot {
  const opener = useRef<HTMLElement | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const pending = useRef<'close' | 'toggle'>(undefined);
  const returnTo = () => toggleFor(opener.current);
  useEffect(() => {
    const target = pending.current;
    pending.current = undefined;
    if (target === 'close' && open) closeRef.current?.focus();
    if (target === 'toggle' && !open) toggleFor(opener.current)?.focus();
  }, [open]);
  return {
    open,
    toggle(from) {
      opener.current = from;
      pending.current = open ? undefined : 'close';
      setOpen(!open);
    },
    close() {
      pending.current = 'toggle';
      setOpen(false);
    },
    closeRef,
    returnTo,
  };
}

interface MainProps {
  layout: Layout;
  page: PageId;
  column: RefObject<HTMLDivElement | null>;
  browserOpen: boolean;
  setBrowserOpen(open: boolean): void;
  panel: PanelSlot;
}

/** The page (the chat on the Chat page), the browser beside it while open, and the agent panel at the right. */
function Main({ layout, page, column, browserOpen, setBrowserOpen, panel }: MainProps) {
  const { label, component: Page } = pageById(page);
  const [splitWidth, setSplitWidth] = useSplitWidth();
  // The chat beside the browser folded away; it comes back with the browser's button, or when the browser closes.
  const [folded, setFolded] = useState(false);
  const current = useCurrent();
  useEffect(() => {
    if (!browserOpen) setFolded(false);
  }, [browserOpen]);
  return (
    <SidebarInset className="min-h-0 min-w-0 overflow-hidden">
      <div className="flex h-full min-h-0 w-full">
        <div
          ref={column}
          data-folded={(browserOpen && folded) || undefined}
          className="group/split relative flex min-w-0 flex-1"
          style={{ '--split-side-width': `${splitWidth}px` } as CSSProperties}
        >
          {layout.main === 'chat' || !Page ? (
            // One chat view per conversation: its composer's draft, quote and scroll start fresh.
            <ChatView
              key={current}
              compact={browserOpen}
              browserOpen={browserOpen}
              onOpenBrowser={() => setBrowserOpen(true)}
              panel={panel}
            />
          ) : (
            <Page compact={browserOpen} />
          )}
          {browserOpen && !folded && (
            <div className="relative w-0 shrink-0 max-md:hidden">
              <ResizeEdge
                width={splitWidth}
                min={SPLIT_SIDE.min}
                max={SPLIT_SIDE.max}
                label={layout.main === 'chat' ? t('Resize chat') : t('Resize {page}', { page: label })}
                target={() => column.current}
                preview={(split, width) => split.style.setProperty('--split-side-width', `${width}px`)}
                onWidth={setSplitWidth}
                onFold={() => setFolded(true)}
              />
            </div>
          )}
          {browserOpen && (
            <BrowserPanel
              onClose={() => setBrowserOpen(false)}
              onShowSide={folded ? () => setFolded(false) : undefined}
            />
          )}
        </div>
        {layout.panel && <AgentPanelSlot panel={panel} />}
      </div>
    </SidebarInset>
  );
}

/** The agent panel: a column at the right on wide screens, a sheet from the right on phones. */
function AgentPanelSlot({ panel }: { panel: PanelSlot }) {
  const phone = useIsMobile();
  const { session } = useServices();
  const onOpen = (conversation: string) => {
    session.open(conversation);
    if (phone) panel.close();
  };
  if (phone)
    return (
      <Sheet
        open={panel.open}
        onOpenChange={open => {
          if (!open) panel.close();
        }}
      >
        <SheetContent
          id={AGENT_PANEL_ID}
          side="right"
          showCloseButton={false}
          initialFocus={panel.closeRef}
          finalFocus={() => panel.returnTo() ?? true}
          className="w-full gap-0 p-0 sm:max-w-sm"
        >
          <SheetTitle className="sr-only">{t('Agent panel')}</SheetTitle>
          <SheetDescription className="sr-only">{t('Activity, takeovers, upcoming and identity')}</SheetDescription>
          <AgentPanel onClose={panel.close} closeRef={panel.closeRef} onOpen={onOpen} />
        </SheetContent>
      </Sheet>
    );
  if (!panel.open) return null;
  return (
    <aside id={AGENT_PANEL_ID} aria-label={t('Agent panel')} className="flex h-full w-[22.5rem] shrink-0 border-l">
      <AgentPanel onClose={panel.close} closeRef={panel.closeRef} onOpen={onOpen} />
    </aside>
  );
}
