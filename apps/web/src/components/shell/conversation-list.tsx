import { MAIN, type Topic } from '@mose/protocol';
import { Archive, ArchiveRestore, Ellipsis, Hand, Pencil, Pin, PinOff, Plus, Search, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Kbd } from '@/components/ui/kbd';
import {
  SidebarContent,
  SidebarGroup,
  SidebarGroupAction,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuButton,
  SidebarMenuItem,
} from '@/components/ui/sidebar';
import { ago, sortTopics } from '@/lib/chat/topics.ts';
import { isLive } from '@/lib/chat/turn.ts';
import { useAppState, useCurrent, useServices } from '@/lib/connection/context.ts';
import { NEW_TOPIC } from '@/lib/connection/conversations.ts';
import { t } from '@/lib/i18n.ts';
import { cn } from '@/lib/utils';
import { DeleteDialog, RenameDialog } from './topic-dialogs.tsx';

/** Search with its … menu (Show archived chats), Main chat first, then the side chats; archived ones only on request. */
export function ConversationList({ onOpen, onSearch }: { onOpen(conversation: string): void; onSearch(): void }) {
  const topics = useAppState(state => state.topics);
  const current = useCurrent();
  const mainBusy = isLive(useAppState(state => state.conversations[MAIN]?.turn));
  const { live, archived } = useMemo(() => sortTopics(topics), [topics]);
  const [showArchived, setShowArchived] = useState(false);
  // The topic whose Rename or Delete dialog is open.
  const [renaming, setRenaming] = useState<Topic>();
  const [deleting, setDeleting] = useState<Topic>();
  const row = (topic: Topic) => (
    <TopicItem
      key={topic.id}
      topic={topic}
      active={current === topic.id}
      onOpen={onOpen}
      onRename={() => setRenaming(topic)}
      onDelete={() => setDeleting(topic)}
    />
  );

  return (
    <>
      <SidebarHeader className="flex-row items-center gap-2 py-3 ps-3 pe-4">
        <button
          type="button"
          onClick={onSearch}
          className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-full border bg-white/76 ps-2.5 pe-4 font-medium text-muted-foreground text-subheadline shadow-none hover:bg-accent dark:bg-[rgb(56_56_56/80%)]"
        >
          <Search className="size-[21px]" />
          <span className="flex-1 text-left">{t('Search')}</span>
          <Kbd className="h-auto min-w-0 rounded-none bg-transparent px-0 font-mono font-normal text-caption-2">
            Ctrl K
          </Kbd>
        </button>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <button
                type="button"
                title={t('List options')}
                aria-label={t('List options')}
                className="grid size-6 shrink-0 place-items-center rounded-full text-muted-foreground hover:bg-accent [&_svg]:size-5"
              />
            }
          >
            <Ellipsis />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-auto">
            <DropdownMenuCheckboxItem checked={showArchived} onCheckedChange={setShowArchived}>
              {t('Show archived chats')}
              {archived.length > 0 && ` · ${archived.length}`}
            </DropdownMenuCheckboxItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarHeader>
      <SidebarContent>
        <SidebarGroup className="px-3 py-0">
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton
                className={LIST_ROW}
                isActive={current === MAIN}
                aria-current={current === MAIN ? 'page' : undefined}
                onClick={() => onOpen(MAIN)}
              >
                <span className="flex-1">{t('Main chat')}</span>
                {mainBusy && <BusyDot />}
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarGroup>
        <SidebarGroup className="px-3 py-0">
          <SidebarGroupLabel className={GROUP_LABEL}>{t('Side chats')}</SidebarGroupLabel>
          <SidebarGroupAction
            className={GROUP_ACTION}
            title={t('New side chat')}
            aria-label={t('New side chat')}
            data-active={current === NEW_TOPIC || undefined}
            onClick={() => onOpen(NEW_TOPIC)}
          >
            <Plus />
          </SidebarGroupAction>
          <SidebarGroupContent>
            {live.length === 0 && (
              <p className="px-2 text-caption-1 text-muted-foreground leading-relaxed">
                {t('Start a side chat with +. It keeps its own history.')}
              </p>
            )}
            <SidebarMenu className="gap-px">{live.map(row)}</SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
        {showArchived && archived.length > 0 && (
          <SidebarGroup className="px-3 py-0">
            <SidebarGroupLabel className={GROUP_LABEL}>{t('Archived')}</SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu className="gap-px">{archived.map(row)}</SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        )}
      </SidebarContent>
      <RenameDialog topic={renaming} onClose={() => setRenaming(undefined)} />
      <DeleteDialog topic={deleting} onClose={() => setDeleting(undefined)} />
    </>
  );
}

/** List rows: 36px, radius 12, the title 12px in, regular weight even for the current one. */
const LIST_ROW = 'h-9 rounded-[12px] ps-3 data-active:font-normal';
/** The group label ("Side chats"): 14px medium in secondary grey on a 36px row, its + a 24px button
 * whose cross is 11px (a 19px icon). */
const GROUP_LABEL = 'h-9 px-2.5 text-muted-foreground text-subheadline';
const GROUP_ACTION = 'top-1.5 right-4 size-6 rounded-full text-muted-foreground [&>svg]:size-[19px]';
/**
 * The title runs to 8px from the row's end and sits 5px from the time; hovered or focused, the row makes room for
 * the time and the … button.
 */
const TOPIC_ROOM =
  'gap-[5px] group-has-data-[sidebar=menu-action]/menu-item:pr-2 group-has-data-[sidebar=menu-action]/menu-item:group-focus-within/menu-item:pr-[33px] group-has-data-[sidebar=menu-action]/menu-item:group-hover/menu-item:pr-[33px]';
/** The … on a hovered row: a 24px button, the dots 13px wide in the secondary text color. */
const TOPIC_ACTION =
  'size-6 rounded-full text-muted-foreground peer-hover/menu-button:text-muted-foreground [&>svg]:size-5';

/** A turn runs or waits: a pulsing dot in the accent color. */
function BusyDot({ className }: { className?: string }) {
  return (
    <span
      role="img"
      className={cn('size-1.5 shrink-0 animate-pulse rounded-full bg-primary', className)}
      aria-label={t('Working')}
    />
  );
}

interface TopicItemProps {
  topic: Topic;
  active: boolean;
  onOpen(id: string): void;
  onRename(): void;
  onDelete(): void;
}

/**
 * A topic: its title, a mark when the browser waits for the user there (a hand), there is news (a dot) or work going on
 * (a pulsing dot), and on hover how long ago it changed and a … menu.
 */
function TopicItem({ topic, active, onOpen, onRename, onDelete }: TopicItemProps) {
  const { session } = useServices();
  const offline = useAppState(state => state.link !== 'open');
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        isActive={active}
        aria-current={active ? 'page' : undefined}
        title={topic.title}
        onClick={() => onOpen(topic.id)}
        className={cn(LIST_ROW, TOPIC_ROOM)}
      >
        {topic.pinned && !topic.archived && <Pin className="size-3.5! shrink-0 text-muted-foreground" />}
        <span className={cn('flex-1 truncate', topic.unread && 'font-semibold')}>{topic.title}</span>
        {topic.waiting ? (
          <Hand
            role="img"
            className="size-3.5! shrink-0 text-warning group-hover/menu-item:hidden"
            aria-label={t('Needs you')}
          />
        ) : topic.unread ? (
          <span
            role="img"
            className="size-2 shrink-0 rounded-full bg-primary group-hover/menu-item:hidden"
            aria-label={t('Unread')}
          />
        ) : (
          topic.busy && <BusyDot className="size-2 group-hover/menu-item:hidden" />
        )}
        <span className="hidden shrink-0 text-caption-1 text-muted-foreground group-hover/menu-item:inline">
          {ago(topic.updatedAt)}
        </span>
      </SidebarMenuButton>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <SidebarMenuAction
              showOnHover
              className={TOPIC_ACTION}
              title={t('More')}
              aria-label={t('More: {title}', { title: topic.title })}
            />
          }
        >
          <Ellipsis />
        </DropdownMenuTrigger>
        <DropdownMenuContent side="right" align="start" className="w-auto">
          {!topic.archived && (
            <DropdownMenuItem
              disabled={offline}
              onClick={() => session.updateTopic(topic.id, { pinned: !topic.pinned })}
            >
              {topic.pinned ? <PinOff /> : <Pin />}
              {topic.pinned ? t('Unpin') : t('Pin')}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem disabled={offline} onClick={onRename}>
            <Pencil />
            {t('Rename')}
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={offline}
            onClick={() => session.updateTopic(topic.id, { archived: !topic.archived })}
          >
            {topic.archived ? <ArchiveRestore /> : <Archive />}
            {topic.archived ? t('Unarchive') : t('Archive')}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" disabled={offline} onClick={onDelete}>
            <Trash2 />
            {t('Delete')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </SidebarMenuItem>
  );
}
