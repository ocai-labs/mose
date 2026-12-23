// Wording for Settings → Usage: the ChatGPT plan's limits (its windows, when they reset, its credits), the token
// numbers, and the lines of the by-use table (each use, then its service · model lines).
import {
  type PlanLimits,
  type QuotaWindow,
  SERVICE_PRESETS,
  type TokenTotals,
  type UsageByUse,
  type UsageModelTotals,
  type UsageState,
} from '@mose/protocol';
import { formatAt } from './format.ts';
import { t } from './i18n.ts';

const plans: Record<string, string> = {
  free: 'Free',
  go: 'Go',
  plus: 'Plus',
  pro: 'Pro',
  prolite: 'Pro Lite',
  team: 'Team',
  business: 'Business',
  enterprise: 'Enterprise',
  edu: 'Edu',
};

/** "Plus", "Pro Lite", "Business plus" from OpenAI's plan names (plus, prolite, business_plus…). */
export function planLabel(planType: string): string {
  const known = plans[planType.toLowerCase()];
  return known ?? planType.charAt(0).toUpperCase() + planType.slice(1).replace(/_/g, ' ');
}

/** 300 → 5 hours, 10080 → Weekly. */
export function windowLabel(minutes: number): string {
  if (minutes === 10080) return t('Weekly');
  if (minutes === 1440) return t('Daily');
  if (minutes % 1440 === 0) return t('{count} days', { count: minutes / 1440 });
  if (minutes === 60) return t('{count} hour', { count: 1 });
  if (minutes % 60 === 0) return t('{count} hours', { count: minutes / 60 });
  return minutes === 1 ? t('{count} minute', { count: 1 }) : t('{count} minutes', { count: minutes });
}

/** resetsAt is epoch seconds. Near resets count down; far ones give the date and time in the user's zone. */
export function resetLabel(resetsAt: number | undefined, now = Date.now(), zone?: string): string {
  if (resetsAt === undefined) return '';
  const ms = resetsAt * 1000 - now;
  if (ms <= 0) return t('Resetting soon');
  const minutes = Math.ceil(ms / 60_000);
  if (minutes < 60)
    return minutes === 1
      ? t('Resets in {count} minute', { count: 1 })
      : t('Resets in {count} minutes', { count: minutes });
  const hours = Math.round(minutes / 60);
  if (minutes < 24 * 60)
    return hours === 1 ? t('Resets in {count} hour', { count: 1 }) : t('Resets in {count} hours', { count: hours });
  const at = formatAt(resetsAt * 1000, zone, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  return t('Resets at {time}', { time: at });
}

/** The windows the plan has, in order; a plan may have only the primary one. */
export const quotaWindows = (limits: PlanLimits | undefined): QuotaWindow[] =>
  [limits?.primary, limits?.secondary].filter((window): window is QuotaWindow => window !== undefined);

/** The plan's extra credits in a word or two. */
export function creditsLabel(credits: NonNullable<PlanLimits['credits']>): string {
  if (credits.unlimited) return t('Unlimited');
  return credits.hasCredits ? t('Balance {balance}', { balance: credits.balance ?? '—' }) : t('None');
}

/** 950 → 950, 12_300 → 12.3K, 4_560_000 → 4.56M. */
export function formatTokens(count: number): string {
  if (count < 1000) return String(count);
  const scaled = (divisor: number, unit: string) => `${Number((count / divisor).toPrecision(3))}${unit}`;
  if (count < 1_000_000) return scaled(1000, 'K');
  if (count < 1_000_000_000) return scaled(1_000_000, 'M');
  return scaled(1_000_000_000, 'B');
}

/** Share of input tokens served from the prompt cache, or null with no input. */
export const cacheRatio = (totals: TokenTotals) => (totals.input > 0 ? totals.cached / totals.input : null);

/** 950 ms → 1 s, 135 s → 2 min 15 s, 3 900 s → 1 h 5 min. */
export function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return t('{count} s', { count: seconds });
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return t('{minutes} min {seconds} s', { minutes, seconds: seconds % 60 });
  return t('{hours} h {minutes} min', { hours: Math.floor(minutes / 60), minutes: minutes % 60 });
}

/** A usage line's service: its preset's name while it is connected, "Removed service" once it is not. */
export function serviceLabel({ service, preset }: Pick<UsageModelTotals, 'service' | 'preset'>): string | undefined {
  if (!service) return undefined;
  const known = SERVICE_PRESETS.find(item => item.id === preset);
  return known ? t(known.label) : t('Removed service');
}

export const USAGE_WINDOWS = ['last5h', 'today', 'last7d'] as const;
export type UsageWindow = (typeof USAGE_WINDOWS)[number];

/** A row of the by-use table: a use (Chat, Browser…) or one of its service · model lines; a figure per window. */
export interface UsageLine {
  key: string;
  label: string;
  kind: 'use' | 'model';
  values: Record<UsageWindow, string>;
}

const tokensOf = (totals: Pick<TokenTotals, 'input' | 'output'> | undefined) =>
  totals && totals.input + totals.output > 0 ? formatTokens(totals.input + totals.output) : '—';
const speechOf = (speech: { ms: number; count: number } | undefined) =>
  speech?.count ? `${formatDuration(speech.ms)} · ${t('{count}×', { count: speech.count })}` : '—';
const lineKey = (line: Pick<UsageModelTotals, 'service' | 'model'>) => `${line.service ?? ''}\n${line.model}`;
const modelLabel = (line: Pick<UsageModelTotals, 'service' | 'preset' | 'model'>) => {
  const service = serviceLabel(line);
  return service ? `${service} · ${line.model}` : line.model;
};

/**
 * The by-use table: Chat, Browser, Background (tokens: input and output) and Speech input (audio and utterances), each
 * followed by its service · model lines (those of the last 7 days, which hold every shorter window's); Unclassified
 * only when there are tokens recorded before uses were.
 */
export function usageLines(byUse: NonNullable<UsageState['byUse']>): UsageLine[] {
  const values = (figure: (window: UsageByUse) => string) =>
    Object.fromEntries(USAGE_WINDOWS.map(window => [window, figure(byUse[window])])) as Record<UsageWindow, string>;
  const lines: UsageLine[] = [];
  const uses = [
    ['chat', t('Chat')],
    ['browser', t('Browser')],
    ['background', t('Background')],
  ] as const;
  for (const [use, label] of uses) {
    lines.push({ key: use, label, kind: 'use', values: values(window => tokensOf(window[use])) });
    for (const line of byUse.last7d[use].models)
      lines.push({
        key: `${use}\n${lineKey(line)}`,
        label: modelLabel(line),
        kind: 'model',
        values: values(window => tokensOf(window[use].models.find(other => lineKey(other) === lineKey(line)))),
      });
  }
  lines.push({ key: 'stt', label: t('Speech input'), kind: 'use', values: values(window => speechOf(window.stt)) });
  for (const line of byUse.last7d.stt.models)
    lines.push({
      key: `stt\n${lineKey(line)}`,
      label: modelLabel(line),
      kind: 'model',
      values: values(window => speechOf(window.stt.models.find(other => lineKey(other) === lineKey(line)))),
    });
  const { input, output } = byUse.last7d.unclassified;
  if (input + output > 0)
    lines.push({
      key: 'unclassified',
      label: t('Unclassified'),
      kind: 'use',
      values: values(window => tokensOf(window.unclassified)),
    });
  return lines;
}
