// One idea, personal or from the catalogue: what the agent can do, why now, then Start / More like this / Not
// interested.
import type { IdeaCategory } from '@mose/protocol';
import {
  ArrowRight,
  Check,
  HeartPulse,
  Laptop,
  Lightbulb,
  type LucideIcon,
  Palette,
  ShoppingBag,
  ThumbsUp,
  Users,
  Wallet,
  X,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Item, ItemContent, ItemDescription, ItemMedia, ItemTitle } from '@/components/ui/item';
import { Spinner } from '@/components/ui/spinner';
import type { IdeaTarget } from '@/lib/connection/ideas.ts';
import { t } from '@/lib/i18n.ts';
import { cn } from '@/lib/utils';

const CATEGORY_ICONS: Record<IdeaCategory, LucideIcon> = {
  productivity: Laptop,
  health: HeartPulse,
  finance: Wallet,
  relationships: Users,
  shopping: ShoppingBag,
  interests: Palette,
  other: Lightbulb,
};

/** A personal idea or a catalogue entry, in the one shape the list shows. */
export interface IdeaEntry {
  key: string;
  target: IdeaTarget;
  category: IdeaCategory;
  title: string;
  what: string;
  why?: string | undefined;
  /** For Start: what the composer gets (already in the page's language). */
  prompt: string;
  liked: boolean;
  started: boolean;
  fresh: boolean;
}

export type Feedback = 'more_like_this' | 'not_interested';

export interface IdeaActions {
  /** The idea whose action is on its way. */
  busy: string | undefined;
  offline: boolean;
  onStart(idea: IdeaEntry): void;
  onFeedback(idea: IdeaEntry, kind: Feedback): void;
}

export function IdeaItem({ idea, busy, offline, onStart, onFeedback }: IdeaActions & { idea: IdeaEntry }) {
  const Icon = CATEGORY_ICONS[idea.category];
  const working = busy === idea.key;
  const disabled = working || offline;
  return (
    <Item className="items-start px-2 py-3 hover:bg-accent/40">
      <ItemMedia variant="tile">
        <Icon />
      </ItemMedia>
      <ItemContent className="min-w-0 gap-0.5">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <ItemTitle className="wrap-anywhere whitespace-normal text-subheadline/5">{idea.title}</ItemTitle>
          {idea.fresh && (
            <Badge variant="secondary" className="h-4.5 px-1.5 text-caption-2">
              {t('New')}
            </Badge>
          )}
          {idea.started && (
            <Badge variant="outline" className="h-4.5 gap-1 px-1.5 text-caption-2">
              <Check className="size-2.5" />
              {t('Started')}
            </Badge>
          )}
        </div>
        <ItemDescription className="wrap-anywhere line-clamp-none text-subheadline/5">{idea.what}</ItemDescription>
        {idea.why && (
          <ItemDescription className="wrap-anywhere line-clamp-none text-caption-1/4 text-muted-foreground/80">
            {idea.why}
          </ItemDescription>
        )}
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <Button size="sm" className="rounded-full" disabled={disabled} onClick={() => onStart(idea)}>
            {working && <Spinner className="size-3.5" />}
            {t("Let's do it")}
            <ArrowRight />
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className={cn('rounded-full text-muted-foreground', idea.liked && 'text-primary')}
            disabled={disabled || idea.liked}
            aria-pressed={idea.liked}
            onClick={() => onFeedback(idea, 'more_like_this')}
          >
            <ThumbsUp />
            {idea.liked ? t('Will suggest more like this') : t('More like this')}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className="rounded-full text-muted-foreground"
            disabled={disabled}
            onClick={() => onFeedback(idea, 'not_interested')}
          >
            <X />
            {t('Not interested')}
          </Button>
        </div>
      </ItemContent>
    </Item>
  );
}
