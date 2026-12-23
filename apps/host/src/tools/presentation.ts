// What a step card shows, built from an allowlist: the title from the registry, a URL without credentials, query
// or fragment, a short detail with secrets hidden, at most one thumbnail per run of steps, and a delegated task's
// report cleaned the same way. Raw arguments and raw results are never stored for pages.
import {
  type ChatItem,
  type TaskReport,
  TaskReportSchema,
  type ToolPresentation,
  type ToolStatus,
} from '@mose/protocol';
import type { Redactor } from '../shared/redact.ts';
import { toolRow, toolTitle } from './registry.ts';

type ToolItem = Extract<ChatItem, { kind: 'tool' }>;

const DETAIL_MAX = 600;
/** The longest fact or note of a report on a card. */
const REPORT_TEXT_MAX = 1000;
/** A base64 JPEG from the runner (300 KB) with its data-URL prefix. */
const THUMBNAIL_MAX = 300_100;

/** http(s) only, no user or password, no query or fragment (they can carry codes and tokens). */
export function safeUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return undefined;
    url.search = '';
    url.hash = '';
    return url.href.slice(0, 2048);
  } catch {
    return undefined;
  }
}

export function cleanDetail(value: unknown, redactor: Redactor, max = DETAIL_MAX): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = redactor
    .text(value)
    .replace(/data:[^,\s]+,[A-Za-z0-9+/=_-]+/g, '[image]')
    .trim()
    .slice(0, max);
  return text || undefined;
}

export function thumbnailUrl(base64: unknown): string | undefined {
  if (typeof base64 !== 'string' || !/^[A-Za-z0-9+/]{4,}={0,2}$/.test(base64)) return undefined;
  const url = `data:image/jpeg;base64,${base64}`;
  return url.length <= THUMBNAIL_MAX ? url : undefined;
}

/** The card when the step starts: its title, for a page where it goes, and the part of the input its row allows. */
export function startPresentation(tool: string, input: unknown, redactor: Redactor): ToolPresentation {
  const url = safeUrl((input as { url?: unknown } | null)?.url);
  const detail = cleanDetail(toolRow(tool).detail?.(input), redactor);
  return { title: toolTitle(tool), ...(url ? { url } : {}), ...(detail ? { detail } : {}), status: 'running' };
}

export interface StepOutcome {
  status: ToolStatus;
  /** Text the step produced (a browser result's JSON, or an error); only a short, cleaned part is kept. */
  text?: string;
  thumbnail?: string;
  /** A delegated task's report (browser_task); cleaned and checked here before it reaches the card. */
  report?: TaskReport;
  /** The tool's own card detail (ToolOutcome.detail): shown, cleaned, instead of a detail taken from `text`. */
  detail?: string;
}

/**
 * A report as a card may show it: URLs through safeUrl (a finding without a page URL is dropped), facts and notes
 * through the redactor. Undefined when it still fails TaskReportSchema, since an invalid report would make the page
 * reject the whole chat item.
 */
export function cleanReport(
  report: TaskReport,
  redactor: Redactor,
  log: (line: string) => void = line => console.error(line),
): TaskReport | undefined {
  const text = (value: unknown) => cleanDetail(value, redactor, REPORT_TEXT_MAX);
  const findings = (Array.isArray(report.findings) ? report.findings : []).flatMap(finding => {
    const url = safeUrl(finding?.url);
    const fact = text(finding?.fact);
    return url && fact && typeof finding.id === 'string' ? [{ id: finding.id.slice(0, 32), fact, url }] : [];
  });
  const finalUrl = safeUrl(report.finalUrl);
  const unfinished = text(report.unfinished);
  const needsUser = text(report.needsUser);
  const parsed = TaskReportSchema.safeParse({
    taskId: report.taskId,
    kind: report.kind,
    status: report.status,
    findings,
    ...(finalUrl ? { finalUrl } : {}),
    ...(unfinished ? { unfinished } : {}),
    ...(needsUser ? { needsUser } : {}),
  });
  if (parsed.success) return parsed.data;
  log(
    `[chat] dropped an invalid task report from the card: ${parsed.error.issues.map(issue => issue.message).join('; ')}`,
  );
  return undefined;
}

/** The card when the step ends. A browser result's title and URL win over raw text for the detail. */
export function finishPresentation(
  previous: ToolPresentation | undefined,
  outcome: StepOutcome,
  redactor: Redactor,
  log?: (line: string) => void,
): ToolPresentation {
  let detail: string | undefined;
  let url: string | undefined;
  if (outcome.detail !== undefined) detail = cleanDetail(outcome.detail, redactor);
  else if (outcome.text) {
    const value = parseObject(outcome.text);
    if (value) {
      url = safeUrl(value.url);
      detail = cleanDetail(typeof value.title === 'string' ? value.title : undefined, redactor);
    } else if (outcome.status === 'error' || outcome.status === 'user_turn')
      detail = cleanDetail(outcome.text, redactor);
  }
  const thumbnail = thumbnailUrl(outcome.thumbnail);
  const report = outcome.report ? cleanReport(outcome.report, redactor, log) : undefined;
  const { thumbnail: _old, ...rest } = previous ?? {};
  return {
    ...rest,
    ...(detail ? { detail } : {}),
    ...(url ? { url } : {}),
    ...(thumbnail ? { thumbnail } : {}),
    ...(report ? { report } : {}),
    status: outcome.status,
  };
}

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * One picture per run of steps: when `latest` gets a thumbnail, the steps right before it (back to the first
 * non-tool item) lose theirs. Returns the items to replace.
 */
export function dropEarlierThumbnails(items: readonly ChatItem[], latestId: string): ToolItem[] {
  const at = items.findIndex(item => item.id === latestId);
  const changed: ToolItem[] = [];
  for (let index = at - 1; index >= 0; index--) {
    const item = items[index]!;
    if (item.kind !== 'tool') break;
    if (!item.presentation?.thumbnail) continue;
    const { thumbnail: _dropped, ...presentation } = item.presentation;
    changed.push({ ...item, presentation });
  }
  return changed;
}
