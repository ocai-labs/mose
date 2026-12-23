import { Check, Globe, Wrench, X } from 'lucide-react';
import { Spinner } from '@/components/ui/spinner';
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from '@/components/ui/trace';
import {
  groupStatus,
  hostOf,
  isBrowserStep,
  type StepItem,
  type StepStatus,
  stepStatus,
  stepTitle,
} from '@/lib/chat/stream.ts';
import { t } from '@/lib/i18n.ts';
import { cn } from '@/lib/utils';
import { MarkdownContent } from './message-markdown';

export function StatusIcon({ status, className }: { status: StepStatus; className?: string }) {
  if (status === 'running') return <Spinner className={cn('size-3.5 text-primary', className)} />;
  if (status === 'failed') return <X className={cn('size-3.5 text-destructive', className)} />;
  return <Check className={cn('size-3.5 text-success', className)} />;
}

export function KindIcon({ item, className }: { item: StepItem; className?: string }) {
  const Icon = isBrowserStep(item) ? Globe : Wrench;
  return <Icon className={cn('size-3.5 shrink-0', className)} />;
}

/** Running lines shimmer and failed lines turn red; finished ones stay plain. */
const TRACE_STATUS: Record<StepStatus, 'running' | 'error' | undefined> = {
  running: 'running',
  failed: 'error',
  ok: undefined,
};

/** What the host shows of a step (never its raw arguments): the page, its words about it, a picture of the page. */
export function StepDetail({ item }: { item: StepItem }) {
  const { url, detail, thumbnail } = item.presentation ?? {};
  if (!url && !detail && !thumbnail)
    return <p className="text-caption-1 text-muted-foreground">{t('This step has no details.')}</p>;
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {url && (
        <a
          className="truncate text-caption-1 text-muted-foreground underline underline-offset-3"
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          title={url}
        >
          {hostOf(url)}
        </a>
      )}
      {detail && <MarkdownContent text={detail} />}
      {thumbnail && (
        <img
          className="block max-h-105 w-full rounded-lg border bg-black object-contain object-top"
          src={thumbnail}
          alt={t('Browser view for this step')}
          loading="lazy"
        />
      )}
    </div>
  );
}

export function StepRow({ item }: { item: StepItem }) {
  const presentation = item.presentation?.status;
  let note: string | undefined;
  if (presentation === 'cancelled') note = t('Stopped');
  else if (presentation === 'user_turn') note = t('Waiting for you');
  const status = stepStatus(item);
  return (
    <TraceCollapsible>
      <TraceCollapsibleTrigger>
        <TraceLine status={note ? undefined : TRACE_STATUS[status]}>
          <TraceIcon>
            <KindIcon item={item} />
          </TraceIcon>
          <TraceTitle>{stepTitle(item)}</TraceTitle>
          {note ? (
            <TraceDescription>{note}</TraceDescription>
          ) : (
            <TraceIcon>
              <StatusIcon status={status} />
            </TraceIcon>
          )}
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent className="text-foreground">
        <StepDetail item={item} />
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

/** A run of steps as one line (how many, and the latest), opening to every step. */
export function StepsChip({ items }: { items: StepItem[] }) {
  const latest = items.at(-1);
  if (!latest) return null;
  const status = groupStatus(items);
  const count = items.length === 1 ? t('{count} step', { count: 1 }) : t('{count} steps', { count: items.length });
  return (
    <TraceCollapsible className="max-w-[min(100%,40rem)]">
      <TraceCollapsibleTrigger>
        <TraceLine status={TRACE_STATUS[status]}>
          <TraceIcon>
            <StatusIcon status={status} />
          </TraceIcon>
          <TraceTitle className="shrink-0">{count}</TraceTitle>
          <TraceDescription className="min-w-0 shrink truncate">{stepTitle(latest)}</TraceDescription>
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent>
        <Trace>
          {items.map(item => (
            <StepRow key={item.id} item={item} />
          ))}
        </Trace>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}
