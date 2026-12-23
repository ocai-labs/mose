// Ideas: "ways I can help", a few personal ideas first (made after each nightly reflection, or with
// Refresh), then the catalogue of common uses by category, then the settings. Start puts the idea's first message
// in the main chat's composer, for the user to send or change.
import { type IdeasState, MAIN } from '@mose/protocol';
import { Lightbulb, RefreshCw, Sparkles } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { NotConnected } from '@/components/not-connected.tsx';
import { PageHeader } from '@/components/page-header.tsx';
import { PageFrame, pageColumn } from '@/components/page-layout.tsx';
import type { PageProps } from '@/components/pages.tsx';
import { SectionHeading } from '@/components/section-heading.tsx';
import { Button } from '@/components/ui/button';
import { Empty, EmptyDescription, EmptyMedia } from '@/components/ui/empty';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Spinner } from '@/components/ui/spinner';
import { usePage } from '@/hooks/use-page.ts';
import { useTimeZone } from '@/hooks/use-time-zone.ts';
import { useAppState, useServices, useSituation, useUnavailable } from '@/lib/connection/context.ts';
import { t } from '@/lib/i18n.ts';
import { catalogueText, ideaHostText } from '@/lib/idea-texts.ts';
import {
  canRefresh,
  catalogueLabel,
  emptyIdeasText,
  groupCatalogue,
  refreshLabel,
  sourceLabel,
  updatedLabel,
} from '@/lib/ideas.ts';
import { cn } from '@/lib/utils';
import { type Feedback, type IdeaActions, type IdeaEntry, IdeaItem } from './idea-item.tsx';
import { IdeaSettingsSection } from './settings.tsx';

export function IdeasPage({ compact }: PageProps) {
  const { session } = useServices();
  const { go } = usePage();
  const state = useAppState(app => app.ideas.state);
  const online = useAppState(app => app.link === 'open');
  const unavailable = useUnavailable('ideas');
  const offline = useSituation().blocked.actions;
  const [busy, setBusy] = useState<string>();
  const actions = session.domains.ideas;

  // Ideas new when the page showed them keep their mark while it stays open; the host stops counting them.
  const fresh = useRef(new Set<string>());
  useEffect(() => {
    if (!state?.newCount || !online) return;
    for (const idea of state.ideas.slice(0, state.newCount)) fresh.current.add(idea.id);
    actions.seen().catch(() => {});
  }, [actions, state, online]);

  const run = (key: string, work: () => Promise<unknown>) => {
    setBusy(key);
    work()
      .catch((failure: Error) => session.fail(ideaHostText(failure.message)))
      .finally(() => setBusy(undefined));
  };
  const listProps: IdeaActions = {
    busy,
    offline,
    onStart: idea =>
      run(idea.key, async () => {
        await actions.start(idea.target);
        session.setDraft(MAIN, idea.prompt);
        session.open(MAIN);
        go('chat');
      }),
    onFeedback: (idea: IdeaEntry, kind: Feedback) => run(idea.key, () => actions.feedback(idea.target, kind)),
  };

  const refresh = state && (
    <Button
      variant="outline"
      size="sm"
      className="rounded-full"
      disabled={offline || !canRefresh(state) || busy === 'refresh'}
      onClick={() => run('refresh', () => actions.regenerate())}
    >
      {state.generating || busy === 'refresh' ? <Spinner className="size-3.5" /> : <RefreshCw />}
      {busy === 'refresh' ? t('Thinking…') : refreshLabel(state)}
    </Button>
  );

  return (
    <PageFrame label={t('Ideas')} compact={compact}>
      <PageHeader title={t('Ideas')}>{refresh}</PageHeader>
      {unavailable ? (
        <NotConnected className="flex-1" />
      ) : (
        <ScrollArea className="min-h-0 flex-1">
          <div className={cn(pageColumn({ compact }), 'flex flex-col gap-6 pt-2 pb-10')}>
            <div>
              <h2 className="font-semibold text-title-3">{t('Ways I can help')}</h2>
              <p className="py-2 text-muted-foreground text-subheadline">
                {t('I’m always thinking about new ways to help you, from your recent chats, goals and memory.')}
              </p>
            </div>
            {!state && !offline && <p className="text-muted-foreground text-subheadline">{t('Loading…')}</p>}
            {state && <ForYou state={state} fresh={fresh.current} {...listProps} />}
            {state && <Catalogue state={state} {...listProps} />}
            {state && (
              <IdeaSettingsSection
                state={state}
                disabled={offline || busy === 'settings'}
                onChange={settings => run('settings', () => actions.configure(settings))}
              />
            )}
          </div>
        </ScrollArea>
      )}
    </PageFrame>
  );
}

function ForYou({ state, fresh, ...listProps }: IdeaActions & { state: IdeasState; fresh: Set<string> }) {
  const zone = useTimeZone();
  const ideas: IdeaEntry[] = state.ideas.map(idea => ({
    key: idea.id,
    target: { ideaId: idea.id },
    category: idea.category,
    title: idea.title,
    what: idea.what,
    why: `${idea.why} (${sourceLabel(idea.source)})`,
    prompt: idea.prompt,
    liked: idea.state === 'liked',
    started: idea.state === 'accepted',
    fresh: fresh.has(idea.id),
  }));
  return (
    <section aria-label={t('For you')}>
      <SectionHeading>
        <Sparkles className="size-4 text-primary" />
        {t('For you')}
        <span className="font-normal text-caption-1 text-muted-foreground">{updatedLabel(state, zone)}</span>
      </SectionHeading>
      {state.generating && (
        <p className="flex items-center gap-2 px-2 py-3 text-muted-foreground text-subheadline">
          <Spinner />
          {t('Thinking of new ideas from your recent chats…')}
        </p>
      )}
      {ideas.map(idea => (
        <IdeaItem key={idea.key} idea={idea} {...listProps} />
      ))}
      {ideas.length === 0 && !state.generating && (
        <Empty className="my-2 border">
          <EmptyMedia variant="icon">
            <Lightbulb />
          </EmptyMedia>
          <EmptyDescription>{emptyIdeasText(state)}</EmptyDescription>
        </Empty>
      )}
      {state.note && <p className="px-2 text-caption-1 text-muted-foreground">{ideaHostText(state.note)}</p>}
    </section>
  );
}

function Catalogue({ state, ...listProps }: IdeaActions & { state: IdeasState }) {
  const groups = useMemo(() => groupCatalogue(state.catalogue), [state.catalogue]);
  return groups.map(group => (
    <section key={group.category} aria-label={catalogueLabel(group.category)}>
      <SectionHeading>{catalogueLabel(group.category)}</SectionHeading>
      {group.entries.map(entry => (
        <IdeaItem
          key={entry.id}
          {...listProps}
          idea={{
            key: entry.id,
            target: { catalogId: entry.id },
            category: entry.category,
            ...catalogueText(entry.id, entry),
            liked: entry.liked,
            started: entry.started,
            fresh: false,
          }}
        />
      ))}
    </section>
  ));
}
