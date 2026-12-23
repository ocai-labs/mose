import { type ChatItem, MAIN, type SearchHit, type SearchHitKind, type Topic } from '@mose/protocol';
import { Brain, FileText, type LucideIcon, MessageCircle, MessagesSquare, Pin } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { NotConnected } from '@/components/not-connected.tsx';
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command';
import { Kbd } from '@/components/ui/kbd';
import { ScrollArea } from '@/components/ui/scroll-area';
import { ago } from '@/lib/chat/topics.ts';
import { useAppState, useServices } from '@/lib/connection/context.ts';
import { isUnavailable } from '@/lib/connection/domain.ts';
import { t } from '@/lib/i18n.ts';
import { type HitTarget, hitTarget } from '@/lib/navigation.ts';
import { hitTitle, recentConversations, searchGroups } from '@/lib/search.ts';

const kindIcons: Record<SearchHitKind, LucideIcon> = {
  conversation: MessageCircle,
  doc: FileText,
  memory: Brain,
};
interface Row {
  key: string;
  icon: LucideIcon;
  title: string;
  snippet: string;
  at?: string | undefined;
  target: HitTarget;
}

export interface SearchDialogProps {
  open: boolean;
  onOpenChange(open: boolean): void;
  onSelect(target: HitTarget): void;
}

interface SearchResult {
  query: string;
  hits?: SearchHit[];
  error?: string;
  unavailable?: boolean;
}

/** The host's answer for `text`, asked 200 ms after the typing stops; an answer for an older text is dropped. */
function useSearch(text: string): SearchResult {
  const { session } = useServices();
  const search = session.domains.search;
  const [result, setResult] = useState<SearchResult>({ query: '' });
  useEffect(() => {
    if (!text) return;
    let live = true;
    const timer = setTimeout(() => {
      search.query(text).then(
        hits => {
          if (live) setResult({ query: text, hits });
        },
        (failure: Error) => {
          if (!live) return;
          setResult(
            isUnavailable(failure) ? { query: text, unavailable: true } : { query: text, error: failure.message },
          );
        },
      );
    }, 200);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [search, text]);
  return result;
}

const recentRows = (mainItems: readonly ChatItem[], topics: readonly Topic[]): Row[] =>
  recentConversations(mainItems, topics).map(entry => ({
    key: entry.id,
    icon: entry.id === MAIN ? Pin : MessagesSquare,
    title: entry.title,
    snippet: entry.summary,
    at: entry.at,
    target: { type: 'conversation', id: entry.id },
  }));

const hitGroups = (hits: readonly SearchHit[], topics: readonly Topic[]) =>
  searchGroups(hits).map(group => ({
    label: group.label,
    rows: group.hits.map(
      (hit): Row => ({
        key: hit.key,
        icon: kindIcons[hit.kind],
        title: hitTitle(hit, topics),
        snippet: hit.snippet,
        at: hit.at,
        target: hitTarget(hit),
      }),
    ),
  }));

/**
 * The command palette (the rail's Search, Ctrl/Cmd+K): recent conversations when empty, otherwise hits in the chats,
 * documents and memory. Snippets are plain text.
 */
export function SearchDialog({ open, onOpenChange, onSelect }: SearchDialogProps) {
  const mainItems = useAppState(state => state.conversations[MAIN]?.items);
  const topics = useAppState(state => state.topics);
  const [query, setQuery] = useState('');
  useEffect(() => {
    if (open) setQuery('');
  }, [open]);
  const text = query.trim();
  const result = useSearch(text);
  const groups = useMemo(() => {
    if (text) return result.query === text && result.hits ? hitGroups(result.hits, topics) : [];
    return [{ label: t('Recent'), rows: recentRows(mainItems ?? [], topics) }];
  }, [text, result, mainItems, topics]);
  const choose = (row: Row) => {
    onOpenChange(false);
    onSelect(row.target);
  };
  const answered = result.query === text;
  const searching = text && !answered;
  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
      title={t('Search')}
      description={t('Search chats, documents and memory')}
      className="top-[12%] gap-0 sm:max-w-xl"
    >
      <Command shouldFilter={false} label={t('Search')} className="p-0 *:data-[slot=command-input-wrapper]:p-0">
        <CommandInput
          value={query}
          onValueChange={setQuery}
          maxLength={200}
          placeholder={t('Search chats, documents and memory')}
          className="h-12 placeholder:text-muted-foreground"
          groupClassName="h-auto! rounded-none! border-x-0 border-t-0 border-b border-border bg-transparent px-3 dark:bg-transparent has-[>[data-align=inline-start]]:[&>input]:pl-2 *:data-[slot=input-group-addon]:pl-0! [&_svg]:opacity-100"
        >
          <Kbd className="ml-2 hidden h-auto min-w-0 shrink-0 rounded border bg-transparent px-1.5 font-mono font-normal text-caption-2 sm:block">
            Esc
          </Kbd>
        </CommandInput>
        <ScrollArea className="max-h-[60vh]">
          <CommandList className="max-h-none overflow-visible p-2">
            {answered && result.unavailable && <NotConnected />}
            {answered && result.error && (
              <p role="alert" className="px-2 py-6 text-center text-destructive text-subheadline">
                {result.error}
              </p>
            )}
            {searching && (
              <p className="px-2 py-6 text-center text-muted-foreground text-subheadline">{t('Searching…')}</p>
            )}
            {text && answered && result.hits?.length === 0 && (
              <CommandEmpty className="text-muted-foreground">
                {t('No results for “{query}”', { query: text })}
              </CommandEmpty>
            )}
            {groups.map(group => (
              <CommandGroup
                key={group.label}
                heading={group.label}
                className="mb-1 p-0 **:[[cmdk-group-heading]]:pt-2 **:[[cmdk-group-heading]]:pb-1"
              >
                {group.rows.map(row => (
                  <CommandItem
                    key={row.key}
                    value={row.key}
                    onSelect={() => choose(row)}
                    className="items-start gap-3 py-2 text-left data-selected:bg-accent [&>svg:last-child]:hidden data-selected:*:[svg]:text-muted-foreground"
                  >
                    <row.icon className="mt-0.5 text-muted-foreground" />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-2">
                        <span className="truncate font-medium">{row.title}</span>
                      </span>
                      {row.snippet && (
                        <span className="wrap-anywhere line-clamp-2 text-caption-1 text-muted-foreground">
                          {row.snippet}
                        </span>
                      )}
                    </span>
                    {row.at && Number.isFinite(Date.parse(row.at)) && (
                      <span className="shrink-0 text-caption-1 text-muted-foreground">{ago(row.at)}</span>
                    )}
                  </CommandItem>
                ))}
              </CommandGroup>
            ))}
          </CommandList>
        </ScrollArea>
      </Command>
    </CommandDialog>
  );
}
