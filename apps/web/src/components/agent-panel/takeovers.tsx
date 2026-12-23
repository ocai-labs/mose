import { MAIN, type Takeover, type Topic } from '@mose/protocol';
import { ChevronDown, Globe } from 'lucide-react';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Item, ItemActions, ItemContent, ItemDescription, ItemMedia, ItemTitle } from '@/components/ui/item';
import { takeoverLength } from '@/lib/chat/activity.ts';
import { messageTimeLabel } from '@/lib/chat/message-time.ts';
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

/** The times you took the browser over and handed it back, newest first. */
export function Takeovers() {
  const takeovers = useAppState(state => state.takeovers);
  const topics = useAppState(state => state.topics);
  return <TakeoverList takeovers={takeovers} topics={topics} />;
}

interface TakeoverListProps {
  takeovers: readonly Takeover[];
  topics: readonly Topic[];
  zone?: string | undefined;
}

export function TakeoverList({ takeovers, topics, zone }: TakeoverListProps) {
  return (
    <section className={PANEL_SECTION}>
      <PanelHeading>{t('Takeover log')}</PanelHeading>
      {takeovers.map(takeover => (
        <TakeoverRow
          key={takeover.tookOverAt}
          takeover={takeover}
          where={takeoverWhere(takeover, topics)}
          zone={zone}
        />
      ))}
      {takeovers.length === 0 && (
        <EmptyHint>{t('When the agent needs you to sign in or decide something, it shows up here.')}</EmptyHint>
      )}
    </section>
  );
}

/** Why the user took it: the chat whose wait it was for, or their own idea. */
function takeoverWhere(takeover: Takeover, topics: readonly Topic[]): string {
  if (takeover.conversation === undefined) return t('You took over the browser yourself');
  if (takeover.conversation === MAIN) return t('For the main chat');
  const title = topics.find(topic => topic.id === takeover.conversation)?.title;
  return title ? t('For {title}', { title }) : t('For a side chat');
}

interface TakeoverRowProps {
  takeover: Takeover;
  where: string;
  zone?: string | undefined;
}

/** Why and when it came back; it opens to the full times. */
function TakeoverRow({ takeover, where, zone }: TakeoverRowProps) {
  const length = takeoverLength(takeover);
  return (
    <Collapsible>
      <Item size="xs" className={cn(PANEL_ROW, PANEL_BUTTON_ROW, 'group/takeover')} render={<CollapsibleTrigger />}>
        <ItemMedia className={PANEL_ICON}>
          <Globe />
        </ItemMedia>
        <ItemContent className={PANEL_TEXT}>
          <ItemTitle className={PANEL_TITLE}>{t('Took over the browser')}</ItemTitle>
          <ItemDescription className={PANEL_NOTE}>{where}</ItemDescription>
          <ItemDescription className={PANEL_TIME}>
            {takeover.returnedAt
              ? t('Handed back · {time}', { time: messageTimeLabel(takeover.returnedAt, zone) })
              : t('Still with you')}
          </ItemDescription>
        </ItemContent>
        <ItemActions className="self-start">
          <ChevronDown className="size-4 text-muted-foreground transition-transform group-data-[panel-open]/takeover:rotate-180" />
        </ItemActions>
      </Item>
      <CollapsibleContent>
        {/* Under the title: past the 40px icon and the 8px gap. */}
        <dl className="mb-2 ml-12 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 rounded-xl bg-secondary p-3 text-caption-1">
          <dt className="text-muted-foreground">{t('Took over')}</dt>
          <dd>{messageTimeLabel(takeover.tookOverAt, zone)}</dd>
          {takeover.returnedAt && (
            <>
              <dt className="text-muted-foreground">{t('Handed back')}</dt>
              <dd>{messageTimeLabel(takeover.returnedAt, zone)}</dd>
            </>
          )}
          {length && (
            <>
              <dt className="text-muted-foreground">{t('Duration')}</dt>
              <dd>{length}</dd>
            </>
          )}
        </dl>
      </CollapsibleContent>
    </Collapsible>
  );
}
