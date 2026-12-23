// The browser agent's structured report (browser/report.ts): findings recorded as it reads and filed with task_report,
// the fallback when it ends without filing, what the chat agent reads, and the cleaned and checked copy on the
// browser_task card (tools/presentation.ts), for a done, paused and waiting task.
import { type TaskReport, TaskReportSchema, WireChatItemSchema } from '@mose/protocol';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { BrowserWaitInfo } from '../../src/browser/agent-browser.ts';
import { BROWSER_TASK, browserTaskTool } from '../../src/browser/task.ts';
import { TranscriptStore } from '../../src/chat/transcript.ts';
import type { ModelChoice } from '../../src/model/provider.ts';
import { Redactor } from '../../src/shared/redact.ts';
import { DelegatedTasks } from '../../src/tasks/delegated.ts';
import type { HostTool, ToolOutcome, TurnScope } from '../../src/tools/host-tool.ts';
import { cleanReport, finishPresentation } from '../../src/tools/presentation.ts';
import { runTool } from '../../src/tools/wrapper.ts';
import { cardScope } from './helpers/card-scope.ts';
import { harness, SECRET } from './helpers/harness.ts';
import { type Script, scriptedModel } from './helpers/scripted-model.ts';

function memoryTasks() {
  let n = 0;
  return new DelegatedTasks({ repo: new TranscriptStore(':memory:').tasks, newId: () => `task-${++n}` });
}

/** browser_navigate as the runner answers it: the page's url and title as JSON. */
function navigate(after?: () => void): HostTool<{ url: string }> {
  return {
    name: 'browser_navigate',
    description: 'Open a page.',
    inputSchema: z.object({ url: z.string() }),
    execute: async ({ url }) => {
      after?.();
      return { success: true, content: [{ type: 'text', text: JSON.stringify({ url, title: 'A page' }) }] };
    },
  };
}

function browserTask(
  script: Script[],
  options: { tools?: HostTool[]; wait?: () => BrowserWaitInfo | undefined; tasks?: DelegatedTasks } = {},
) {
  const scripted = scriptedModel(script);
  const tool = browserTaskTool({
    model: { id: 'browser-model', model: scripted.model } as ModelChoice,
    tools: options.tools ?? [navigate()],
    tasks: options.tasks ?? memoryTasks(),
    contextBudget: 100_000,
    waitingIn: () => options.wait?.(),
    maxSteps: 4,
  });
  return { tool, scripted };
}

/** A turn scope whose step cards record the report each one ended with. */
function scopeWith(options: { held?: () => boolean } = {}) {
  const reports = new Map<string, TaskReport | undefined>();
  const scope: TurnScope = {
    ...cardScope().scope,
    heldByUserMessage: () => options.held?.() ?? false,
    cards: { start: () => {}, finish: (id, _tool, outcome) => reports.set(id, outcome.report) },
  };
  return { scope, reports };
}

const go = (url: string, findings?: { fact: string; url?: string }[]) => ({
  tools: [
    { name: 'browser_navigate', input: { url } },
    ...(findings ? [{ name: 'record_findings', input: { findings } }] : []),
  ],
});
const file = (input: Record<string, unknown>) => ({ tools: [{ name: 'task_report', input }] });
const textOf = (outcome: ToolOutcome) => outcome.content.map(part => (part.type === 'text' ? part.text : '')).join('');

describe('the browser report', () => {
  it('collects findings as the agent reads and files the report, for the card and the chat agent', async () => {
    const { tool, scripted } = browserTask([
      go('https://inn.example/rooms', [{ fact: 'A twin room is 32,000 JPY a night.' }]),
      go('https://inn.example/access'),
      file({
        findings: [{ fact: 'It is 8 minutes on foot from Kyoto Station.' }],
        unfinished: 'Did not check breakfast.',
      }),
    ]);
    const turn = scopeWith();
    const outcome = await runTool(tool, { goal: 'Price and access of the inn' }, 'c1', turn.scope);
    const expected: TaskReport = {
      taskId: 'task-1',
      kind: 'browser',
      status: 'done',
      findings: [
        { id: 'f1', fact: 'A twin room is 32,000 JPY a night.', url: 'https://inn.example/rooms' },
        { id: 'f2', fact: 'It is 8 minutes on foot from Kyoto Station.', url: 'https://inn.example/access' },
      ],
      finalUrl: 'https://inn.example/access',
      unfinished: 'Did not check breakfast.',
    };
    expect(turn.reports.get('c1')).toEqual(expected);
    expect(TaskReportSchema.parse(expected)).toEqual(expected);
    expect(scripted.calls).toHaveLength(3);
    // The chat agent reads the same report as compact text, never the browser agent's prose, and never the report
    // object itself.
    expect(textOf(outcome)).toBe(
      [
        'Findings (facts the browser agent read on pages):',
        '- A twin room is 32,000 JPY a night. (https://inn.example/rooms)',
        '- It is 8 minutes on foot from Kyoto Station. (https://inn.example/access)',
        '',
        'Unfinished: Did not check breakfast.',
        '',
        'Last page: https://inn.example/access',
        '',
        'Task task-1 is done. To follow up on it with what the browser agent already saw, call browser_task with ' +
          'continue: "task-1".',
      ].join('\n'),
    );
    expect(outcome.report).toBeUndefined();
  });

  it('refuses a finding with no page URL, and keeps one copy of a repeated finding', async () => {
    const { tool } = browserTask([
      { tools: [{ name: 'record_findings', input: { findings: [{ fact: 'From memory' }] } }] },
      go('https://a.example/', [{ fact: 'Open daily' }, { fact: 'Open daily' }, { fact: 'x', url: 'ftp://a/' }]),
      file({}),
    ]);
    const turn = scopeWith();
    await runTool(tool, { goal: 'Hours' }, 'c1', turn.scope);
    expect(turn.reports.get('c1')?.findings).toEqual([{ id: 'f1', fact: 'Open daily', url: 'https://a.example/' }]);
  });

  it('falls back to the last text as the one unfinished note when the agent never files, with no invented findings', async () => {
    const { tool } = browserTask([go('https://a.example/'), { text: 'The price is 12 USD, I think.' }]);
    const turn = scopeWith();
    const outcome = await runTool(tool, { goal: 'Find the price' }, 'c1', turn.scope);
    expect(turn.reports.get('c1')).toEqual({
      taskId: 'task-1',
      kind: 'browser',
      status: 'done',
      findings: [],
      finalUrl: 'https://a.example/',
      unfinished: 'The price is 12 USD, I think.',
    });
    expect(textOf(outcome)).toContain('No findings: the browser agent recorded no facts from pages.');
    expect(textOf(outcome)).toContain('Unfinished: The price is 12 USD, I think.');
  });

  it('reports a paused task with what it found so far, and a continuation goes on numbering', async () => {
    const tasks = memoryTasks();
    let held = false;
    const first = browserTask([go('https://a.example/', [{ fact: 'Fact one' }]), { text: 'never asked' }], {
      tools: [navigate(() => (held = true))],
      tasks,
    });
    const turn = scopeWith({ held: () => held });
    const outcome = await runTool(first.tool, { goal: 'Look around' }, 'c1', turn.scope);
    expect(turn.reports.get('c1')).toMatchObject({
      taskId: 'task-1',
      status: 'paused',
      findings: [{ id: 'f1', fact: 'Fact one' }],
    });
    expect(textOf(outcome)).toContain('- Fact one (https://a.example/)');
    expect(textOf(outcome)).toContain('Task task-1 is paused.');

    held = false;
    const next = browserTask([go('https://b.example/', [{ fact: 'Fact two' }]), file({})], { tasks });
    const later = scopeWith();
    await runTool(next.tool, { goal: 'Also b', continue: 'task-1' }, 'c2', later.scope);
    expect(later.reports.get('c2')).toMatchObject({
      taskId: 'task-1',
      status: 'done',
      findings: [
        { id: 'f1', url: 'https://a.example/' },
        { id: 'f2', fact: 'Fact two', url: 'https://b.example/' },
      ],
      finalUrl: 'https://b.example/',
    });
  });

  it('leaves a task done when the agent filed its report before a new user message came', async () => {
    let held = false;
    const { tool } = browserTask(
      [
        {
          tools: [...go('https://a.example/').tools, { name: 'task_report', input: { findings: [{ fact: 'Done' }] } }],
        },
      ],
      { tools: [navigate(() => (held = true))] },
    );
    const turn = scopeWith({ held: () => held });
    await runTool(tool, { goal: 'Look' }, 'c1', turn.scope);
    expect(turn.reports.get('c1')).toMatchObject({ status: 'done', findings: [{ id: 'f1', fact: 'Done' }] });
  });

  it('reports a task waiting for the user with what is needed, from the host and not the agent', async () => {
    let wait: BrowserWaitInfo | undefined;
    const { tool } = browserTask([go('https://bank.example/', [{ fact: 'The site asks for a one-time code.' }])], {
      tools: [navigate(() => (wait = { reason: 'captcha', text: 'The site asks for a human check (CAPTCHA)' }))],
      wait: () => wait,
    });
    const turn = scopeWith();
    const outcome = await runTool(tool, { goal: 'Check the balance' }, 'c1', turn.scope);
    expect(outcome.status).toBe('user_turn');
    expect(turn.reports.get('c1')).toMatchObject({
      status: 'waiting_user',
      needsUser: 'The site asks for a human check (CAPTCHA)',
      findings: [{ id: 'f1' }],
    });
    expect(textOf(outcome)).toContain('Needs the user: The site asks for a human check (CAPTCHA)');
  });

  it('reports a failed run with the failed status', async () => {
    const { tool } = browserTask([go('https://a.example/', [{ fact: 'Seen' }]), { error: new Error('provider down') }]);
    const turn = scopeWith();
    await runTool(tool, { goal: 'Look' }, 'c1', turn.scope);
    expect(turn.reports.get('c1')).toMatchObject({ status: 'failed', findings: [{ id: 'f1', fact: 'Seen' }] });
  });
});

describe('the report on the card', () => {
  const redactor = new Redactor([SECRET]);
  const report: TaskReport = {
    taskId: 'task-1',
    kind: 'browser',
    status: 'done',
    findings: [
      { id: 'f1', fact: `The key is ${SECRET}; token=abc123 here.`, url: 'https://a.example/p?session=s1#top' },
      { id: 'f2', fact: 'No page', url: 'javascript:alert(1)' },
      { id: 'f3', fact: 'Behind a sign-in', url: 'https://user:pass@b.example/' },
    ],
    finalUrl: 'https://a.example/done?code=123456',
    unfinished: `Could not use ${SECRET}.`,
    needsUser: 'Password: hunter2-long',
  };

  it('cleans URLs with safeUrl and text with the redactor, dropping findings without a safe page URL', () => {
    const cleaned = cleanReport(report, redactor);
    expect(cleaned).toEqual({
      taskId: 'task-1',
      kind: 'browser',
      status: 'done',
      findings: [{ id: 'f1', fact: 'The key is [hidden]; [hidden] here.', url: 'https://a.example/p' }],
      finalUrl: 'https://a.example/done',
      unfinished: 'Could not use [hidden].',
      needsUser: '[hidden]',
    });
  });

  it('drops an invalid report and logs it, keeping the rest of the card', () => {
    const logged: string[] = [];
    const invalid = { ...report, status: 'lost' } as unknown as TaskReport;
    const card = finishPresentation(
      { title: 'Browse the web', status: 'running' },
      { status: 'done', text: 'Findings…', report: invalid },
      redactor,
      line => logged.push(line),
    );
    expect(card).toEqual({ title: 'Browse the web', status: 'done' });
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain('dropped an invalid task report');
  });

  it('reaches the browser_task card in the conversation, cleaned, and the report tools leave no card', async () => {
    const browser = scriptedModel([
      go('https://a.example/?q=1', [{ fact: `Code ${SECRET}` }]),
      file({ unfinished: 'Nothing else.' }),
    ]);
    const tool = browserTaskTool({
      model: { id: 'browser-model', model: browser.model } as ModelChoice,
      tools: [navigate()],
      tasks: memoryTasks(),
      contextBudget: 100_000,
      waitingIn: () => undefined,
    });
    const h = harness([{ tools: [{ name: BROWSER_TASK, input: { goal: 'Open a.example' } }] }, { text: 'Done.' }], {
      tools: [tool],
    });
    await h.conversation.send('open a.example');
    await h.conversation.idle();
    const items = h.store.page().items;
    expect(items.map(item => (item.kind === 'tool' ? item.tool : item.kind))).toEqual([
      'user',
      'browser_task',
      'browser_navigate',
      'agent',
    ]);
    const card = items.find(item => item.kind === 'tool' && item.tool === BROWSER_TASK);
    expect(card?.kind === 'tool' && card.presentation?.report).toEqual({
      taskId: 'task-1',
      kind: 'browser',
      status: 'done',
      findings: [{ id: 'f1', fact: 'Code [hidden]', url: 'https://a.example/' }],
      finalUrl: 'https://a.example/',
      unfinished: 'Nothing else.',
    });
    // The page accepts the whole item.
    expect(WireChatItemSchema.safeParse(card).success).toBe(true);
    // The chat agent read the findings, redacted, as the tool's result.
    const prompt = JSON.stringify(h.scripted.calls[1]!.prompt);
    expect(prompt).toContain('- Code [hidden] (https://a.example/?q=1)');
    // Nothing invites the chat agent to cite a finding by its id.
    expect(prompt).not.toContain('[f1]');
    expect(prompt).not.toMatch(/cite (?:them|each) by|by id/);
    expect(prompt).not.toContain(SECRET);
  });
});
