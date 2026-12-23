import { MAIN } from '@mose/protocol';
import { Clock, Fingerprint, Hand, List, type LucideIcon, X } from 'lucide-react';
import { Fragment, type ReactNode, type Ref } from 'react';
import { AvatarEditor } from '@/components/agent-avatar.tsx';
import { StatusLine, useStatus } from '@/components/status-line.tsx';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { isLive, turnCaption } from '@/lib/chat/turn.ts';
import { useAppState, useConversation } from '@/lib/connection/context.ts';
import { t } from '@/lib/i18n.ts';
import { cn } from '@/lib/utils';
import { Activity } from './activity.tsx';
import { Identity } from './identity.tsx';
import { Takeovers } from './takeovers.tsx';
import { Upcoming } from './upcoming.tsx';

export const PANEL_TABS = ['activity', 'takeovers', 'upcoming', 'identity'] as const;
export type PanelTab = (typeof PANEL_TABS)[number];

/** A tab: a 28px pill, its icon at 53% until open; the open one on white at 12% (dark) with the soft
 * shadow (floating.ts's SOFT_SHADOW, written out for the open state). */
const TAB =
  "h-7 rounded-[16px] border-0 p-1.5 text-muted-foreground data-active:bg-white data-active:text-foreground dark:text-muted-foreground dark:data-active:border-0 dark:data-active:bg-white/12 [&_svg:not([class*='size-'])]:size-[15px] group-data-[variant=default]/tabs-list:data-active:shadow-[0_2px_8px_rgb(17_17_18/8%),0_2px_16px_rgb(17_17_18/4%)]";

interface AgentPanelProps {
  /** Folds the panel (or closes the sheet on a phone). */
  onClose(): void;
  /** The close button, which a toggle that opens the panel focuses. */
  closeRef?: Ref<HTMLButtonElement>;
  /** Opens a conversation from a row (Activity, a schedule's dialog). */
  onOpen(conversation: string): void;
  /** The tab open at first. */
  defaultTab?: PanelTab;
}

/** Right panel: who the agent is and whether it is connected, then Activity, Takeovers, Upcoming and Identity. */
export function AgentPanel({ onClose, closeRef, onOpen, defaultTab = 'activity' }: AgentPanelProps) {
  const agentName = useAppState(state => state.agentName);
  const name = useAppState(state => state.identity?.name) || agentName;
  const tabs: { value: PanelTab; label: string; icon: LucideIcon; content: ReactNode }[] = [
    { value: 'activity', label: t('Activity'), icon: List, content: <Activity onOpen={onOpen} /> },
    { value: 'takeovers', label: t('Takeovers'), icon: Hand, content: <Takeovers /> },
    { value: 'upcoming', label: t('Upcoming'), icon: Clock, content: <Upcoming onOpen={onOpen} /> },
    { value: 'identity', label: t('Identity'), icon: Fingerprint, content: <Identity /> },
  ];
  return (
    <div className="flex h-full min-h-0 w-full flex-col bg-sidebar text-sidebar-foreground">
      {/* The panel header: a 128px avatar 70px from the top, the name 8px under it, the status 2px under that and
          the tab bar 44px below. */}
      <header className="relative flex flex-col items-center gap-0.5 px-4 pt-[70px] pb-11">
        <Button
          ref={closeRef}
          variant="ghost"
          size="icon-sm"
          className="absolute top-3 right-3 size-9 rounded-full text-muted-foreground"
          aria-label={t('Close agent panel')}
          title={t('Close agent panel')}
          onClick={onClose}
        >
          <X className="size-[26px]" strokeWidth={1.5} />
        </Button>
        <AvatarEditor />
        <div className="mt-1.5 max-w-full truncate font-medium text-title-2">{name}</div>
        <AgentStatus />
      </header>
      <Tabs defaultValue={defaultTab} className="min-h-0 flex-1 gap-2">
        {/* The tab bar: 36px on the card color, 28px tabs with 1px lines between them, the open one lifted. */}
        <TabsList className="mx-4 h-9! w-auto rounded-full bg-card p-1">
          {tabs.map(({ value, label, icon: Icon }, index) => (
            <Fragment key={value}>
              {index > 0 && <span aria-hidden className="h-4 w-px shrink-0 rounded-full bg-border" />}
              <Tooltip>
                <TooltipTrigger render={<TabsTrigger value={value} aria-label={label} className={TAB} />}>
                  <Icon />
                </TooltipTrigger>
                <TooltipContent>{label}</TooltipContent>
              </Tooltip>
            </Fragment>
          ))}
        </TabsList>
        {tabs.map(({ value, content }) => (
          <TabsContent key={value} value={value} className="flex min-h-0 flex-col">
            <ScrollArea className="min-h-0 flex-1">
              {/* Everything starts on the tab bar's 16px line (layout.tsx). */}
              <div className="flex flex-col gap-6 px-4 pt-2 pb-4">{content}</div>
            </ScrollArea>
          </TabsContent>
        ))}
      </Tabs>
    </div>
  );
}

/**
 * The status line under the agent's name: the link's status (connecting, unreachable) when there is one; otherwise
 * what the main chat's turn is doing, a pulsing dot while it runs and a green one once connected and idle.
 */
function AgentStatus() {
  const status = useStatus();
  const { turn } = useConversation(MAIN);
  if (status) return <StatusLine {...status} className="max-w-full text-body-status text-muted-foreground" />;
  const live = isLive(turn);
  const text = turnCaption(turn)?.replace(/…$/, '') ?? (live ? t('Working') : turn ? t('Connected') : undefined);
  if (!text) return null;
  return (
    <span role="status" className="flex min-w-0 max-w-full items-center gap-1.5 text-body-status text-muted-foreground">
      <span className={cn('size-1.5 shrink-0 rounded-full', live ? 'animate-pulse bg-primary' : 'bg-success')} />
      <span className="min-w-0 truncate">{text}</span>
    </span>
  );
}
