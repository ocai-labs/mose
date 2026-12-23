import { type LucideIcon, Monitor, Search, Settings } from 'lucide-react';
import { Fragment } from 'react';
import { AgentAvatar } from '@/components/agent-avatar.tsx';
import { PAGES, type PageId } from '@/components/pages.tsx';
import {
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from '@/components/ui/sidebar';
import { usePage } from '@/hooks/use-page.ts';
import { useAppState } from '@/lib/connection/context.ts';
import { t } from '@/lib/i18n.ts';
import { ideasBadge } from '@/lib/ideas.ts';

export interface RailActions {
  browserOpen: boolean;
  /** The chat alone (the browser closed). */
  onChat(): void;
  onBrowser(): void;
  onSettings(): void;
}

/** The icon rail: the agent's avatar at the top, then the pages (Search after Chat) and Browser, Settings at the bottom. */
export function Rail(actions: RailActions) {
  return (
    <>
      <SidebarHeader className="h-13 shrink-0 items-center pt-3 pb-0">
        <SidebarMenu className="items-center">
          <AgentItem onClick={actions.onChat} />
        </SidebarMenu>
      </SidebarHeader>
      <SidebarContent className="items-center py-3">
        <SidebarMenu className="items-center gap-3">
          <ActionItems {...actions} />
        </SidebarMenu>
      </SidebarContent>
      <SidebarFooter className="items-center pb-3">
        <SidebarMenu className="items-center">
          <RailItem icon={Settings} label={t('Settings')} onClick={actions.onSettings} />
        </SidebarMenu>
      </SidebarFooter>
    </>
  );
}

/** The rail as a row at the top of the phone's sheet; anything picked closes the sheet first. */
export function MobileRail({ onPicked, ...actions }: RailActions & { onPicked(): void }) {
  const pick = (action: () => void) => () => {
    onPicked();
    action();
  };
  return (
    <SidebarMenu className="flex-row flex-wrap gap-2">
      <ActionItems {...actions} onPicked={onPicked} onBrowser={pick(actions.onBrowser)} />
      <RailItem icon={Settings} label={t('Settings')} onClick={pick(actions.onSettings)} />
    </SidebarMenu>
  );
}

type ActionItemsProps = Omit<RailActions, 'onSettings'> & { onPicked?: (() => void) | undefined };

function ActionItems({ browserOpen, onChat, onBrowser, onPicked }: ActionItemsProps) {
  return (
    <>
      <PageItems onChat={onChat} onPicked={onPicked} />
      <RailItem icon={Monitor} label={t('Browser')} active={browserOpen} onClick={onBrowser} />
    </>
  );
}

/** The label of a page's rail item: Ideas says how many new ones wait. */
export function railLabel(id: PageId, base: string, newIdeas: number): string {
  if (id !== 'ideas' || newIdeas === 0) return base;
  if (newIdeas === 1) return t('{label} ({count} new idea)', { label: base, count: 1 });
  return t('{label} ({count} new ideas)', { label: base, count: newIdeas });
}

/**
 * The pages in registry order, with Search right after Chat. Chat leads back to the conversation shown, alone. Ideas
 * carries a dot while new ideas wait.
 */
function PageItems({ onChat, onPicked }: Pick<ActionItemsProps, 'onChat' | 'onPicked'>) {
  const { page, go, openSearch } = usePage();
  const newIdeas = ideasBadge(useAppState(state => state.ideas.state));
  const goPage = (id: PageId) => {
    onPicked?.();
    go(id);
    if (id === 'chat') onChat();
  };
  const search = () => {
    onPicked?.();
    openSearch();
  };
  return PAGES.map(entry => (
    <Fragment key={entry.id}>
      <RailItem
        icon={entry.icon}
        label={railLabel(entry.id, entry.label, newIdeas)}
        active={page === entry.id}
        dot={entry.id === 'ideas' && newIdeas > 0}
        onClick={() => goPage(entry.id)}
      />
      {entry.id === 'chat' && <RailItem icon={Search} label={t('Search (Ctrl K)')} onClick={search} />}
    </Fragment>
  ));
}

/** The agent's avatar at the top of the rail: back to the chat alone. */
function AgentItem({ onClick }: { onClick(): void }) {
  const agentName = useAppState(state => state.agentName);
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        onClick={onClick}
        aria-label={agentName}
        tooltip={{ children: agentName, hidden: false }}
        className="size-10! justify-center rounded-full p-0! hover:bg-transparent group-data-[collapsible=icon]:size-10! group-data-[collapsible=icon]:p-0!"
      >
        <AgentAvatar className="size-10" iconClassName="size-5" />
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

interface RailItemProps {
  icon: LucideIcon;
  label: string;
  active?: boolean;
  /** Something new on that page (unseen ideas). */
  dot?: boolean;
  onClick(): void;
}

/**
 * An icon button in the rail: a 44px circle, the current page on fill-secondary, a 28px icon drawn 1.75px thick; `dot`
 * marks something new on that page.
 */
export function RailItem({ icon: Icon, label, active = false, dot = false, onClick }: RailItemProps) {
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        isActive={active}
        onClick={onClick}
        aria-label={label}
        tooltip={{ children: label, hidden: false }}
        className="relative size-11! justify-center rounded-full p-0! data-active:bg-card group-data-[collapsible=icon]:size-11! group-data-[collapsible=icon]:p-0! [&_svg]:size-7!"
      >
        <Icon strokeWidth={1.75} />
        {dot && (
          // biome-ignore lint/a11y/useAriaPropsSupportedByRole: the item's own label already says how many are new
          <span className="absolute top-1.5 right-1.5 size-2 rounded-full bg-primary" aria-label={t('New content')} />
        )}
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}
