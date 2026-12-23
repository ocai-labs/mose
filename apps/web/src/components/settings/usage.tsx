// Settings → Usage: the ChatGPT plan's limits while a ChatGPT account is signed in (each window's used share and
// reset, the extra credits), then this app's own use: tokens by use (chat, browser, background) with each use's
// service · model lines, speech input's audio and utterances, and the token totals. Asked for each time the page
// opens.
import type { PlanLimits, TokenTotals, UsageState } from '@mose/protocol';
import type { ReactNode } from 'react';
import { Progress } from '@/components/ui/progress';
import { useRequest } from '@/hooks/use-request.ts';
import { useAppState, useServices } from '@/lib/connection/context.ts';
import { t } from '@/lib/i18n.ts';
import {
  cacheRatio,
  creditsLabel,
  formatTokens,
  planLabel,
  quotaWindows,
  resetLabel,
  usageLines,
  windowLabel,
} from '@/lib/usage.ts';
import { cn } from '@/lib/utils';
import { SettingsCard, SettingsPending } from './shared.tsx';

function barColor(percent: number) {
  if (percent >= 100) return '**:data-[slot=progress-indicator]:bg-destructive';
  if (percent >= 70) return '**:data-[slot=progress-indicator]:bg-warning';
  return '';
}

/** Title and note on the left, figure on the right, bar below (turns amber from 70%, red when full). */
export function UsageRow({
  title,
  note,
  value,
  percent,
}: {
  title: ReactNode;
  note?: ReactNode;
  value: ReactNode;
  percent?: number;
}) {
  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="font-medium">{title}</div>
          {note && <div className="text-caption-1 text-muted-foreground">{note}</div>}
        </div>
        <div className="shrink-0 text-muted-foreground text-subheadline tabular-nums">{value}</div>
      </div>
      {percent !== undefined && (
        <Progress
          value={Math.max(0, Math.min(100, percent))}
          aria-label={typeof title === 'string' ? title : undefined}
          className={cn(
            '*:data-[slot=progress-track]:h-1.5 **:data-[slot=progress-indicator]:rounded-full *:data-[slot=progress-track]:bg-foreground/10',
            barColor(percent),
          )}
        />
      )}
    </div>
  );
}

/** The ChatGPT plan's limits: one row per window the plan has (the first named after the plan), then its credits;
 * nothing when the backend gave neither. */
export function PlanLimitsCard({ limits, now = Date.now() }: { limits: PlanLimits; now?: number }) {
  const zone = useAppState(state => state.settings.state?.timeZone);
  const windows = quotaWindows(limits);
  const plan = limits.planType;
  if (!windows.length && !limits.credits) return null;
  return (
    <SettingsCard className="flex flex-col gap-5">
      {windows.map((window, index) => (
        <UsageRow
          key={window.windowMinutes}
          title={
            index === 0 && plan
              ? t('{plan} plan', { plan: planLabel(plan) })
              : t('{window} limit', { window: windowLabel(window.windowMinutes) })
          }
          note={t('{window} limit · {reset}', {
            window: windowLabel(window.windowMinutes),
            reset: resetLabel(window.resetsAt, now, zone) || t('Reset time unknown'),
          })}
          value={t('{percent}% used', { percent: Math.round(window.usedPercent) })}
          percent={window.usedPercent}
        />
      ))}
      {limits.credits && (
        <UsageRow
          title={t('Additional credits')}
          note={t('Used after plan limits are reached')}
          value={creditsLabel(limits.credits)}
        />
      )}
    </SettingsCard>
  );
}

const periods = [
  ['last5h', t('5 hours')],
  ['today', t('Today')],
  ['last7d', t('7 days')],
] as const;
const rows: [string, (totals: TokenTotals) => string][] = [
  [t('Input'), totals => formatTokens(totals.input)],
  [
    t('Cache hits'),
    totals => {
      const ratio = cacheRatio(totals);
      return ratio === null ? '—' : `${Math.round(ratio * 100)}%`;
    },
  ],
  [t('Output'), totals => formatTokens(totals.output)],
  [t('Reasoning'), totals => formatTokens(totals.reasoning)],
  [t('Turns'), totals => String(totals.turns)],
];

/** This app's tokens over the last 5 hours, today and the last 7 days, maintenance turns included. */
export function TokenTable({ tokens }: { tokens: UsageState['tokens'] }) {
  return (
    <table className="w-full text-subheadline tabular-nums">
      <thead className="text-caption-1 text-muted-foreground">
        <tr>
          <th className="pb-2 text-left font-normal">{t('Mose')}</th>
          {periods.map(([key, label]) => (
            <th key={key} className="pb-2 text-right font-normal">
              {label}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map(([label, format]) => (
          <tr key={label} className="border-foreground/8 border-t">
            <th scope="row" className="py-1.5 text-left font-normal">
              {label}
            </th>
            {periods.map(([key]) => (
              <td key={key} className="py-1.5 text-right text-muted-foreground">
                {format(tokens[key])}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/**
 * Tokens (input and output) by use over the last 5 hours, today and the last 7 days, each use followed by its
 * service · model lines; speech input as audio and utterances; Unclassified (with a note) only when there is some.
 */
export function UsageByUseTable({ byUse }: { byUse: NonNullable<UsageState['byUse']> }) {
  const lines = usageLines(byUse);
  return (
    <div className="flex flex-col gap-2">
      <table className="w-full text-subheadline tabular-nums">
        <thead className="text-caption-1 text-muted-foreground">
          <tr>
            <th className="pb-2 text-left font-normal">{t('By use')}</th>
            {periods.map(([key, label]) => (
              <th key={key} className="pb-2 text-right font-normal">
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {lines.map(line => (
            <tr key={line.key} className={cn(line.kind === 'use' && 'border-foreground/8 border-t')}>
              <th
                scope="row"
                className={cn(
                  'text-left',
                  line.kind === 'use'
                    ? 'py-1.5 font-medium'
                    : 'break-all pb-1.5 pl-3 font-normal text-caption-1 text-muted-foreground',
                )}
              >
                {line.label}
              </th>
              {periods.map(([key]) => (
                <td
                  key={key}
                  className={cn(
                    'whitespace-nowrap pl-2 text-right align-top text-muted-foreground',
                    line.kind === 'use' ? 'py-1.5' : 'pb-1.5 text-caption-1',
                  )}
                >
                  {line.values[key]}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {lines.some(line => line.key === 'unclassified') && (
        <p className="text-caption-1 text-muted-foreground">
          {t('Unclassified: recorded before usage was kept by use. It goes once it is 7 days old.')}
        </p>
      )}
    </div>
  );
}

/** Settings → Usage: the plan's limits (with a ChatGPT sign-in) above this app's use by use and its token totals. */
export function Usage() {
  const { session } = useServices();
  const open = useAppState(state => state.link === 'open');
  const [usage, , retry] = useRequest(open ? () => session.domains.settings.usage() : undefined, [session, open]);
  if (!usage.data) return <SettingsPending unavailable={usage.unavailable} error={usage.error} onRetry={retry} />;
  const { limits, tokens, byUse } = usage.data;
  return (
    <div className="flex flex-col gap-3">
      {limits && <PlanLimitsCard limits={limits} />}
      {byUse && (
        <SettingsCard>
          <UsageByUseTable byUse={byUse} />
        </SettingsCard>
      )}
      <SettingsCard>
        <TokenTable tokens={tokens} />
      </SettingsCard>
    </div>
  );
}
