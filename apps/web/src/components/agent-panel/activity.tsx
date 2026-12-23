import { type ActivityEntry, MAIN, type Topic } from '@mose/protocol';
import { Bell, CalendarClock, CircleAlert, MessageSquare, Sunrise, X } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { TaskDialog } from '@/components/task-dialog.tsx';
import { Item, ItemContent, ItemDescription, ItemMedia, ItemTitle } from '@/components/ui/item';
import { useNow } from '@/hooks/use-now.ts';
import { activityLine, activityTime, activityTitle, groupByDay } from '@/lib/chat/activity.ts';
import { useAppState } from '@/lib/connection/context.ts';
import { t } from '@/lib/i18n.ts';
import { cn } from '@/lib/utils';
import {
  EmptyHint,
  PANEL_BUTTON_ROW,
  PANEL_ICON,
  PANEL_NOTE,
  PANEL_ROW,
  PANEL_SECTION,
  PANEL_TEXT,
  PANEL_TIME,
  PANEL_TITLE,
  PanelHeading,
} from './layout.tsx';

/** What happened in every conversation, the morning review's own rows included, newest first by day. A row opens
 * its detail, which opens its conversation (and closes). */
export function Activity({ onOpen }: { onOpen(conversation: string): void }) {
  const entries = useAppState(state => state.activity);
  const topics = useAppState(state => state.topics);
  const now = useNow();
  const [openId, setOpenId] = useState<string>();
  const open = entries.find(entry => entry.id === openId) ?? null;
  return (
    <>
      <ActivityList entries={entries} topics={topics} onOpen={onOpen} onDetail={setOpenId} now={now} />
      <TaskDialog
        entry={open}
        onClose={() => setOpenId(undefined)}
        onOpen={
          open && opens(open.conversation, topics)
            ? () => {
                // The detail closes first: on a wide screen the panel stays open, and its dialog would cover the chat it opened.
                setOpenId(undefined);
                onOpen(open.conversation);
              }
            : undefined
        }
      />
    </>
  );
}

/** A row opens only a conversation that still exists. */
const opens = (conversation: string, topics: readonly Topic[]) =>
  conversation === MAIN || topics.some(topic => topic.id === conversation);

interface ActivityListProps {
  entries: readonly ActivityEntry[];
  /** Every topic: a row opens only a conversation that still exists. */
  topics: readonly Topic[];
  onOpen(conversation: string): void;
  /** Opens an entry's detail (the task dialog) instead: every row opens. */
  onDetail?: ((id: string) => void) | undefined;
  zone?: string | undefined;
  now?: number;
}

export function ActivityList({ entries, topics, onOpen, onDetail, zone, now = Date.now() }: ActivityListProps) {
  if (entries.length === 0)
    return (
      <EmptyHint>
        {t('Nothing yet. What the agent does in every chat, and the morning review, shows up here.')}
      </EmptyHint>
    );
  return groupByDay(entries, zone, now).map(day => (
    <section key={day.label} className={PANEL_SECTION}>
      <PanelHeading>{day.label}</PanelHeading>
      {day.items.map(entry => (
        <ActivityRow
          key={entry.id}
          entry={entry}
          zone={zone}
          onOpen={
            onDetail
              ? () => onDetail(entry.id)
              : opens(entry.conversation, topics)
                ? () => onOpen(entry.conversation)
                : undefined
          }
        />
      ))}
    </section>
  ));
}

const KIND_ICON: Record<ActivityEntry['kind'], ReactNode> = {
  turn: <MessageSquare />,
  run: <CalendarClock />,
  reminder: <Bell />,
  review: <Sunrise />,
};

/** The kind's icon, or what went wrong. */
function entryIcon(entry: ActivityEntry): ReactNode {
  if (entry.status === 'failed') return <X className="text-destructive" />;
  if (entry.status === 'needs_user' || entry.status === 'blocked') return <CircleAlert className="text-warning" />;
  return KIND_ICON[entry.kind];
}

interface ActivityRowProps {
  entry: ActivityEntry;
  zone?: string | undefined;
  /** Opens the entry's conversation; absent when it is gone. */
  onOpen?: (() => void) | undefined;
}

/** Icon, the conversation's title, how it ended with its summary, and the time. */
export function ActivityRow({ entry, zone, onOpen }: ActivityRowProps) {
  const time = activityTime(entry.at, zone);
  const pending = entry.review === 'pending';
  return (
    <Item
      size="xs"
      className={cn(PANEL_ROW, onOpen && PANEL_BUTTON_ROW)}
      render={onOpen ? <button type="button" onClick={onOpen} /> : undefined}
    >
      <ItemMedia className={PANEL_ICON}>{entryIcon(entry)}</ItemMedia>
      <ItemContent className={PANEL_TEXT}>
        <ItemTitle className={PANEL_TITLE}>{activityTitle(entry)}</ItemTitle>
        <ItemDescription className={cn('wrap-anywhere', PANEL_NOTE)}>{activityLine(entry)}</ItemDescription>
        <ItemDescription className={PANEL_TIME}>
          {pending ? t('{time} · For the morning review', { time }) : time}
        </ItemDescription>
      </ItemContent>
    </Item>
  );
}
