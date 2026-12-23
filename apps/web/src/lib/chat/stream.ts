// Turns the flat chat item list into what the conversation shows: messages stay as they are, runs of tool steps
// collapse into one step group, drawn as a browser card when it used the browser and not drawn otherwise.
import type { ChatItem, TaskReport, ToolStatus } from '@mose/protocol';
import { t } from '@/lib/i18n.ts';

export type StepItem = Extract<ChatItem, { kind: 'tool' }>;
/** One row of its own: a message, a host notice, a reminder going off, a scheduled run's header, or
 * a request card. */
export type MessageItem = Extract<
  ChatItem,
  { kind: 'user' | 'agent' | 'notice' | 'reminder' | 'run' | 'request' | 'doc' }
>;
export type StepStatus = 'running' | 'ok' | 'failed';
type NarrationItem = Extract<ChatItem, { kind: 'agent' }>;
export type Entry =
  | { type: 'message'; item: MessageItem }
  /** notes: the agent's narration between the run's steps ("Denver done, Phoenix next"), oldest first. */
  | { type: 'steps'; id: string; items: StepItem[]; browser: boolean; notes: NarrationItem[] };

const messageKinds: ReadonlySet<string> = new Set(['user', 'agent', 'notice', 'reminder', 'run', 'request', 'doc']);
export const isStep = (item: ChatItem): item is StepItem => item.kind === 'tool';
/** The browser tools: `browser_navigate`, `browser.navigate`, … */
export const isBrowserStep = (item: StepItem) => /^browser[._]/.test(item.tool);

/**
 * The conversation's rows: each user message, reply, notice, reminder, scheduled run's header and
 * request card, and
 * each run of steps as one group (a scheduled run's steps follow its header like any turn's). A task is one run: the
 * agent's narration between its steps (commentary in the same turn, right after a step) joins the run instead of
 * splitting it into a card per step. Kinds this page does not know (a newer host) are skipped, and so is where the host
 * started a new context window: the conversation reads on as one.
 */
export function chatEntries(items: readonly ChatItem[]): Entry[] {
  const entries: Entry[] = [];
  for (const item of items) {
    const last = entries.at(-1);
    if (!isStep(item)) {
      if (last?.type === 'steps' && isNarration(item, last.items)) last.notes.push(item);
      else if (messageKinds.has(item.kind)) entries.push({ type: 'message', item: item as MessageItem });
      continue;
    }
    if (last?.type === 'steps' && sameTurn(last.items.at(-1), item)) {
      last.items.push(item);
      last.browser ||= isBrowserStep(item);
    } else entries.push({ type: 'steps', id: item.id, items: [item], browser: isBrowserStep(item), notes: [] });
  }
  return entries;
}

/**
 * The rows the conversation draws, as a chat app's: messages and cards, and the browser card of a run that used the
 * browser. A run that never did (a search, a picture made) is not drawn: what the agent did is in Activity.
 * Its narration still shows, as the replies it is.
 */
export function conversationEntries(items: readonly ChatItem[]): Entry[] {
  return chatEntries(items).flatMap(entry =>
    entry.type !== 'steps' || entry.browser ? [entry] : entry.notes.map(item => ({ type: 'message' as const, item })),
  );
}

/** Commentary right after a run's step, in the same turn: the agent narrating between steps. */
function isNarration(item: ChatItem, run: readonly StepItem[]): item is NarrationItem {
  return item.kind === 'agent' && item.phase === 'commentary' && sameTurn(run.at(-1), item);
}

/** An item without a turn id (a host notice, an older item) is taken as the same turn. */
function sameTurn(a: ChatItem | undefined, b: ChatItem): boolean {
  const left = a && 'turnId' in a ? a.turnId : undefined;
  const right = 'turnId' in b ? b.turnId : undefined;
  return left === undefined || right === undefined || left === right;
}

/** A stopped step counts as finished, not failed. */
export function stepStatus(item: StepItem): StepStatus {
  if (item.presentation?.status === 'cancelled') return 'ok';
  if (!item.done) return 'running';
  return item.success === false || item.presentation?.status === 'error' ? 'failed' : 'ok';
}

export function groupStatus(items: readonly StepItem[]): StepStatus {
  if (items.some(item => stepStatus(item) === 'running')) return 'running';
  return items.some(item => stepStatus(item) === 'failed') ? 'failed' : 'ok';
}

/** Short labels for the browser tools, until the host words a step itself (presentation.title). */
const toolTitles: Record<string, string> = {
  browser_navigate: t('Open page'),
  browser_read_page: t('Read page'),
  browser_snapshot: t('Inspect page elements'),
  browser_screenshot: t('View page screenshot'),
  browser_click: t('Click page'),
  browser_type: t('Fill in text'),
  browser_key: t('Press keys'),
  browser_scroll: t('Scroll page'),
  browser_wait: t('Wait for page'),
  browser_back: t('Go back'),
  browser_tab_list: t('View tabs'),
  browser_tab_switch: t('Switch tab'),
  browser_tab_new: t('Open tab'),
  browser_tab_close: t('Close tab'),
};

/** The host's title for a step, else a label for its tool: browser_click → Click page, any_tool → any tool. */
export function stepTitle(item: StepItem): string {
  if (item.presentation?.title) return item.presentation.title;
  const name = item.tool.replaceAll('.', '_');
  return toolTitles[name] ?? name.replace(/^browser_/, t('Browser · ')).replaceAll('_', ' ');
}

/** A run's state as a browser card shows it: its last step's own status, or what its steps add up to. */
export function stepsState(items: readonly StepItem[]): ToolStatus {
  const status = items.at(-1)?.presentation?.status;
  if (status) return status;
  const group = groupStatus(items);
  return group === 'running' ? 'running' : group === 'failed' ? 'error' : 'done';
}

/** A run's picture for its card: the newest thumbnail its steps left (the host keeps one on a run's latest step). */
export function stepsPicture(steps: readonly StepItem[]): string | undefined {
  return steps.findLast(step => step.presentation?.thumbnail)?.presentation?.thumbnail;
}

/** The page a run was last on. */
export function stepsUrl(steps: readonly StepItem[]): string | undefined {
  return steps.findLast(step => step.presentation?.url)?.presentation?.url;
}

/**
 * The report of the run's latest delegated task (presentation.report on its call's card). A later call of the same tool
 * without one yet (a second browser_task in the turn) is a newer task, so the older report no longer stands for the
 * card.
 */
export function stepsReport(steps: readonly StepItem[]): TaskReport | undefined {
  const at = steps.findLastIndex(step => step.presentation?.report);
  const step = steps[at];
  if (!step?.presentation?.report) return undefined;
  return steps.slice(at + 1).some(later => later.tool === step.tool) ? undefined : step.presentation.report;
}

/** A URL's host without `www.`: youtube.com. */
export function hostOf(url: string | undefined): string {
  if (!url) return '';
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

/** What a reply's bubble shows of the text revealed so far, and whether it is still the typing dots (no words yet). */
export function replyBubble(revealed: string, revealing: boolean): { text: string; dots: boolean } {
  return { text: revealed, dots: revealing && revealed.trim() === '' };
}
