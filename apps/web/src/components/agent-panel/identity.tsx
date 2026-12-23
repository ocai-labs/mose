import type { Identity as IdentityState } from '@mose/protocol';
import { Heart } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { usePage } from '@/hooks/use-page.ts';
import { useTimeZone } from '@/hooks/use-time-zone.ts';
import { useAppState } from '@/lib/connection/context.ts';
import { formatDateTime, formatShortDate } from '@/lib/format.ts';
import { t } from '@/lib/i18n.ts';
import { cn } from '@/lib/utils';
import { EmptyHint } from './layout.tsx';

/** SOUL (persona, dated by the agent's birthday) and MEMORY cards, then the newest nightly reflection and the last
 * consolidation; the name is the panel's header. The files themselves are in System Files. */
export function Identity() {
  const identity = useAppState(state => state.identity);
  const zone = useTimeZone();
  return <IdentityView identity={identity} zone={zone} />;
}

export function IdentityView({ identity, zone }: { identity: IdentityState | undefined; zone?: string | undefined }) {
  if (!identity) return <EmptyHint>{t('Not connected yet.')}</EmptyHint>;
  return (
    <div className="flex flex-col gap-3 pt-1">
      <div className="grid grid-cols-2 gap-3">
        <IdentityCard
          className="bg-rose-600"
          title="SOUL"
          note={t('Persona · only you can edit')}
          dateLabel={t('Born')}
          date={identity.bornAt ? formatShortDate(identity.bornAt, zone) : '—'}
        />
        <IdentityCard
          className="bg-indigo-700"
          title="MEMORY"
          note={t('Memory · handled with care')}
          dateLabel={t('Updated')}
          date={identity.memoryUpdatedAt ? formatShortDate(identity.memoryUpdatedAt, zone) : '—'}
        />
      </div>
      {identity.dream && <LastDream dream={identity.dream} />}
      <Consolidation identity={identity} zone={zone} />
    </div>
  );
}

interface IdentityCardProps {
  title: string;
  note: string;
  dateLabel: string;
  date: string;
  className: string;
}

function IdentityCard({ title, note, dateLabel, date, className }: IdentityCardProps) {
  return (
    <div className={cn('flex aspect-[1.15] flex-col rounded-2xl p-3.5 text-white', className)}>
      <div className="font-semibold text-body">{title}</div>
      <div className="font-mono text-caption-2 uppercase tracking-wider opacity-80">{note}</div>
      <div className="mt-auto flex items-end justify-between">
        <div>
          <div className="text-caption-2 opacity-70">{dateLabel}</div>
          <div className="font-mono text-subheadline">{date}</div>
        </div>
        <Heart className="size-4 fill-current opacity-70" />
      </div>
    </div>
  );
}

/** The newest nightly reflection: its day, the host's counts, its first move for the next day, and a way to read it. */
function LastDream({ dream }: { dream: NonNullable<IdentityState['dream']> }) {
  const { openFile } = usePage();
  const messages = dream.userTurns === 1 ? t('1 message') : t('{count} messages', { count: dream.userTurns });
  return (
    <section className="rounded-2xl bg-secondary p-3.5">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="font-medium">{t('Latest dream')}</h3>
        <span className="font-mono text-caption-1 text-muted-foreground">{dream.date}</span>
      </div>
      <p className="mt-1 text-caption-1 text-muted-foreground">
        {t('{messages} · {rate}% without a correction', {
          messages,
          rate: Math.round(dream.correctionFreeRate * 100),
        })}
      </p>
      {dream.firstMove && (
        <p className="mt-2 text-caption-1 leading-relaxed">
          <span className="text-muted-foreground">{t('First move: ')}</span>
          {dream.firstMove}
        </p>
      )}
      <Button variant="secondary" size="sm" className="mt-2" onClick={() => openFile(dream.path)}>
        {t('Read it')}
      </Button>
    </section>
  );
}

/** What the host last changed when it tidied memory/, file by file, and what is still waiting in the inbox. */
function Consolidation({ identity, zone }: { identity: IdentityState; zone?: string | undefined }) {
  const last = identity.consolidation;
  const report = last?.report;

  let waiting = t('No candidate memories awaiting consolidation');
  if (identity.inboxCount === 1) waiting = t('{count} candidate memory awaiting consolidation', { count: 1 });
  else if (identity.inboxCount > 1)
    waiting = t('{count} candidate memories awaiting consolidation', { count: identity.inboxCount });

  return (
    <section className="rounded-2xl bg-secondary p-3.5">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="font-medium">{t('Recent consolidation')}</h3>
        {last && <span className="text-caption-1 text-muted-foreground">{formatDateTime(last.at, zone)}</span>}
      </div>
      {!last && (
        <p className="mt-1 text-caption-1 text-muted-foreground">
          {t('Memory has not been consolidated yet. {waiting}.', { waiting })}
        </p>
      )}
      {last && !report && <p className="mt-1 text-caption-1 text-muted-foreground">{waiting}.</p>}
      {report && (
        <>
          {report.changed.length === 0 ? (
            <p className="mt-1 text-caption-1 text-muted-foreground">{t('No files changed.')}</p>
          ) : (
            <ul className="mt-2 flex flex-col gap-2">
              {report.changed.map(change => (
                <li key={change.path} className="text-caption-1">
                  <div className="wrap-anywhere font-mono">{change.path}</div>
                  <div className="text-muted-foreground leading-relaxed">{change.note}</div>
                </li>
              ))}
            </ul>
          )}
          <p className="mt-2 text-caption-1 text-muted-foreground">
            {t('Kept {kept} · Rejected {rejected} · {waiting}', {
              kept: report.kept,
              rejected: report.rejected,
              waiting,
            })}
          </p>
        </>
      )}
    </section>
  );
}
