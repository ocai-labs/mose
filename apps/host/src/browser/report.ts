// The browser agent's structured report: fixed fields instead of
// free text, so the chat reply states only facts the agent read on pages. The agent records each fact it reads with
// record_findings as it goes (kept in the task's state, so they survive a pause, the step cap and a continuation, with
// ids f1, f2, … across the whole task, which stay internal: the chat agent reads the facts without them, so its reply
// never cites them), and files task_report last: what is unfinished and
// what only the user can do. The task layer gives the rest (id, kind, status, the page it ended on). An agent that
// ends without task_report leaves its last text as the one unfinished note; findings are never read out of text.
import type { TaskFinding, TaskReport } from '@mose/protocol';
import { z } from 'zod';
import type { RunEnding } from '../tasks/run.ts';
import type { DelegatedTask } from '../tasks/types.ts';
import { type HostTool, textOutcome } from '../tools/host-tool.ts';
import { safeUrl } from '../tools/presentation.ts';

export const RECORD_FINDINGS = 'record_findings';
export const TASK_REPORT = 'task_report';
/** The task state keys: the page the browser agent ended on, and its findings (JSON). */
export const LAST_URL = 'lastUrl';
const FINDINGS = 'findings';
/** The most findings one task keeps. */
export const MAX_FINDINGS = 40;
const FACT_MAX = 500;
const NOTE_MAX = 1000;

/** What the agent filed with task_report, besides findings. */
export interface FiledReport {
  unfinished?: string;
  needsUser?: string;
}

/** The findings a task has recorded so far, oldest first. */
export function findingsOf(state: Record<string, string>): TaskFinding[] {
  try {
    const value: unknown = JSON.parse(state[FINDINGS] ?? '[]');
    if (!Array.isArray(value)) return [];
    return value.filter(
      (item): item is TaskFinding =>
        typeof item?.id === 'string' && typeof item.fact === 'string' && typeof item.url === 'string',
    );
  } catch {
    return [];
  }
}

const findingInput = z.object({
  fact: z
    .string()
    .min(1)
    .max(FACT_MAX)
    .describe('One short, self-contained fact as the page states it (numbers, names, dates and prices as shown).'),
  url: z.string().max(2048).optional().describe('The http(s) page the fact is on. Default: the page you are on now.'),
});
type FindingInput = z.infer<typeof findingInput>;
const findingsInput = z.array(findingInput).max(10);
const reportInput = z.object({
  findings: findingsInput.optional(),
  unfinished: z.string().max(NOTE_MAX).optional(),
  needsUser: z.string().max(NOTE_MAX).optional(),
});

/** Adds findings to the task's state; the text says each one's id, or why one was not recorded. */
function record(state: Record<string, string>, input: readonly FindingInput[]): string {
  const findings = findingsOf(state);
  const lines: string[] = [];
  for (const { fact, url: given } of input) {
    const url = given?.trim() || state[LAST_URL];
    const text = fact.replace(/\s+/g, ' ').trim();
    if (!url || !safeUrl(url)) {
      lines.push(`Not recorded (no http(s) page URL): ${text.slice(0, 80)}`);
      continue;
    }
    const same = findings.find(finding => finding.fact === text && finding.url === url);
    if (same) {
      lines.push(`Already recorded as ${same.id}.`);
      continue;
    }
    if (findings.length >= MAX_FINDINGS) {
      lines.push(`Not recorded: a task keeps at most ${MAX_FINDINGS} findings.`);
      continue;
    }
    const id = `f${findings.length + 1}`;
    findings.push({ id, fact: text, url });
    lines.push(`Recorded as ${id}.`);
  }
  state[FINDINGS] = JSON.stringify(findings);
  return lines.join('\n') || 'Nothing to record.';
}

/** The report tools of one run, over the task's state; `filed` is called when the agent files its report. */
export function reportTools(state: Record<string, string>, filed: (report: FiledReport) => void): HostTool[] {
  const recordFindings: HostTool<{ findings: FindingInput[] }> = {
    name: RECORD_FINDINGS,
    description:
      'Record facts the goal needs right after you read them on a page, so they are kept even if the task is paused. ' +
      'Only facts you read on a page, never from memory. You can call it in the same step as your next browser action.',
    inputSchema: z.object({ findings: findingsInput.min(1) }),
    execute: async ({ findings }) => textOutcome(true, record(state, findings)),
  };
  const taskReport: HostTool<z.infer<typeof reportInput>> = {
    name: TASK_REPORT,
    description:
      'File your report and end this run: call it once, last, when the goal is done or you are blocked. findings: ' +
      'facts not recorded yet. unfinished: what you did not get to or could not confirm (leave it out when nothing). ' +
      'needsUser: what only the user can do (a code, a CAPTCHA, a choice that is theirs), left out when nothing.',
    inputSchema: reportInput,
    execute: async ({ findings, unfinished, needsUser }) => {
      const recorded = findings?.length ? `${record(state, findings)}\n` : '';
      filed({
        ...(unfinished?.trim() ? { unfinished: unfinished.trim() } : {}),
        ...(needsUser?.trim() ? { needsUser: needsUser.trim() } : {}),
      });
      return textOutcome(true, `${recorded}Report filed. Stop here.`);
    },
  };
  return [recordFindings, taskReport];
}

/**
 * The report of a run: the findings the task recorded, what the agent filed (or, when it filed nothing, its last text
 * as the unfinished note), and from the task layer its id, kind, status and last page. A wait for the user names what
 * is needed, whatever the agent said.
 */
export function browserReport(
  task: Pick<DelegatedTask, 'id' | 'status' | 'state'>,
  filed: FiledReport | undefined,
  lastText: string,
  ending: RunEnding,
): TaskReport {
  const finalUrl = task.state[LAST_URL];
  const unfinished = filed ? filed.unfinished : lastText.trim().slice(0, NOTE_MAX) || undefined;
  const needsUser = ending?.kind === 'waiting' ? ending.text : filed?.needsUser;
  return {
    taskId: task.id,
    kind: 'browser',
    status: task.status,
    findings: findingsOf(task.state),
    ...(finalUrl ? { finalUrl } : {}),
    ...(unfinished ? { unfinished } : {}),
    ...(needsUser ? { needsUser } : {}),
  };
}

/** The report as the chat agent reads it, before the line on how the task stands. */
export function reportText(report: TaskReport): string {
  const lines = report.findings.length
    ? [
        'Findings (facts the browser agent read on pages):',
        ...report.findings.map(finding => `- ${finding.fact} (${finding.url})`),
      ]
    : ['No findings: the browser agent recorded no facts from pages.'];
  if (report.unfinished) lines.push('', `Unfinished: ${report.unfinished}`);
  if (report.needsUser) lines.push('', `Needs the user: ${report.needsUser}`);
  if (report.finalUrl) lines.push('', `Last page: ${report.finalUrl}`);
  return lines.join('\n');
}
