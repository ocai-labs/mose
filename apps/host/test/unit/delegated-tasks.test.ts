// Delegated tasks (tasks/, browser/task.ts): browser_task as a task with an id, a status and its own compacted
// history, stored with the conversation. Continue by id, pause on a new user message, wait for the user and resume
// after the hand-back, a new task ending the older one, the idle TTL, a host restart, and the history's compaction.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModelMessage } from 'ai';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { BrowserWaitInfo } from '../../src/browser/agent-browser.ts';
import { browserTaskTool } from '../../src/browser/task.ts';
import { TranscriptStore } from '../../src/chat/transcript.ts';
import type { ModelChoice } from '../../src/model/provider.ts';
import { DelegatedTasks, TASK_IDLE_TTL_MS } from '../../src/tasks/delegated.ts';
import {
  addStep,
  emptyHistory,
  IMAGE_REMOVED,
  KEEP_STEPS,
  NOTE_MAX,
  OUTPUT_MAX,
  runMessages,
} from '../../src/tasks/history.ts';
import type { HostTool, TurnScope } from '../../src/tools/host-tool.ts';
import { runTool } from '../../src/tools/wrapper.ts';
import { cardScope } from './helpers/card-scope.ts';
import { type Script, scriptedModel } from './helpers/scripted-model.ts';

const PNG = 'iVBORw0KGgo'.repeat(400);

function tasksOn(store = new TranscriptStore(':memory:'), now?: () => number) {
  let n = 0;
  return new DelegatedTasks({ repo: store.tasks, newId: () => `task-${++n}`, ...(now ? { now } : {}) });
}

/** browser_navigate as the runner answers it: the page's url and title as JSON, plus a screenshot. */
function navigate(after?: () => void): HostTool<{ url: string }> {
  return {
    name: 'browser_navigate',
    description: 'Open a page.',
    inputSchema: z.object({ url: z.string() }),
    execute: async ({ url }) => {
      after?.();
      return {
        success: true,
        content: [
          { type: 'text', text: JSON.stringify({ url, title: 'A page', text: 'x'.repeat(10_000) }) },
          { type: 'image', mediaType: 'image/png', base64: PNG },
        ],
      };
    },
  };
}

function setup(
  script: Script[],
  options: {
    after?: () => void;
    wait?: () => BrowserWaitInfo | undefined;
    tasks?: DelegatedTasks;
    maxSteps?: number;
  } = {},
) {
  const scripted = scriptedModel(script);
  const tasks = options.tasks ?? tasksOn();
  const tool = browserTaskTool({
    model: { id: 'browser-model', model: scripted.model } as ModelChoice,
    tools: [navigate(options.after)],
    tasks,
    contextBudget: 100_000,
    waitingIn: () => options.wait?.(),
    maxSteps: options.maxSteps ?? 5,
  });
  return { tool, scripted, tasks };
}

function scope(options: { held?: () => boolean; conversation?: string } = {}): TurnScope {
  const base = cardScope(options.conversation ? { conversation: options.conversation } : {});
  return { ...base.scope, heldByUserMessage: () => options.held?.() ?? false };
}

const go = (url: string) => ({ tools: [{ name: 'browser_navigate', input: { url } }] });
const textOf = (outcome: { content: { type: string; text?: string }[] }) =>
  outcome.content.map(part => part.text ?? '').join('');
const promptOf = (call: { prompt: unknown[] }) => JSON.stringify(call.prompt);

describe('browser_task as a delegated task', () => {
  it('continues a finished task with its own history and the addendum', async () => {
    const { tool, scripted, tasks } = setup([
      go('https://shop.example/item'),
      { text: 'The item costs 12 USD (https://shop.example/item).' },
      { text: 'Shipping is free (same page).' },
    ]);
    const first = await runTool(tool, { goal: 'Find the price' }, 'c1', scope());
    expect(textOf(first)).toContain('Task task-1 is done.');
    expect(textOf(first)).toContain('continue: "task-1"');
    const second = await runTool(tool, { goal: 'Also check shipping', continue: 'task-1' }, 'c2', scope());
    expect(textOf(second)).toContain('Shipping is free');
    // The page it ended on carries over from the first run.
    expect(textOf(second)).toContain('Last page: https://shop.example/item');
    const resumed = promptOf(scripted.calls[2]!);
    expect(resumed).toContain('Goal: Find the price');
    expect(resumed).toContain('Added to the goal since');
    expect(resumed).toContain('https://shop.example/item');
    expect(resumed).toContain('The item costs 12 USD');
    expect(resumed).toContain('Continue this task. Added to the goal: Also check shipping');
    expect(tasks.get('task-1')).toMatchObject({ status: 'done', addenda: ['Also check shipping'] });
  });

  it('pauses at the step boundary on a new user message, and resumes from there', async () => {
    let held = false;
    const { tool, scripted, tasks } = setup(
      [go('https://a.example/1'), go('https://a.example/2'), { text: 'Read both pages.' }],
      { after: () => (held = true) },
    );
    const paused = await runTool(tool, { goal: 'Read the pages' }, 'c1', scope({ held: () => held }));
    expect(scripted.calls).toHaveLength(1);
    expect(paused.success).toBe(true);
    expect(textOf(paused)).toContain('Paused: the user sent a new message. Task task-1 is paused.');
    expect(textOf(paused)).toContain('continue: "task-1"');
    const stored = tasks.get('task-1')!;
    expect(stored.status).toBe('paused');
    expect(stored.history.steps).toHaveLength(1);
    // While the message is still undelivered, nothing runs or changes.
    const refused = await runTool(tool, { goal: 'Go on', continue: 'task-1' }, 'c2', scope({ held: () => true }));
    expect(refused.status).toBe('cancelled');
    expect(scripted.calls).toHaveLength(1);
    // The chat agent read the message and continues the same task.
    held = false;
    const after = await runTool(tool, { goal: 'Go on', continue: 'task-1' }, 'c3', scope({ held: () => false }));
    expect(promptOf(scripted.calls[1]!)).toContain('https://a.example/1');
    expect(promptOf(scripted.calls[1]!)).toContain('Continue this task. Added to the goal: Go on');
    expect(textOf(after)).toContain('Task task-1 is done.');
  });

  it('waits for the user, does not run while the wait is on, and resumes after the hand-back', async () => {
    let wait: BrowserWaitInfo | undefined;
    let asked = false;
    const { tool, scripted, tasks } = setup(
      [go('https://bank.example/login'), go('https://bank.example/home'), { text: 'Balance: 40 EUR.' }],
      {
        // Only the first page asks the user to sign in.
        after: () => {
          if (!asked) wait = { reason: 'login_required', text: 'The site bank.example needs you to sign in' };
          asked = true;
        },
        wait: () => wait,
      },
    );
    const waiting = await runTool(tool, { goal: 'Check the balance' }, 'c1', scope());
    expect(waiting.status).toBe('user_turn');
    expect(textOf(waiting)).toContain('The browser now waits for the user: The site bank.example needs you to sign in');
    expect(textOf(waiting)).toContain('Task task-1 is waiting_user. Once they hand the browser back');
    expect(tasks.get('task-1')!.status).toBe('waiting_user');
    // Continued before the user handed the browser back: no model call, still waiting.
    const early = await runTool(tool, { goal: 'Go on', continue: 'task-1' }, 'c2', scope());
    expect(early.status).toBe('user_turn');
    expect(scripted.calls).toHaveLength(1);
    // The hand-back clears the wait; continuing resumes the same task with its steps.
    wait = undefined;
    const resumed = await runTool(tool, { goal: 'The user signed in; go on', continue: 'task-1' }, 'c3', scope());
    const prompt = promptOf(scripted.calls[1]!);
    expect(prompt).toContain('https://bank.example/login');
    expect(prompt).toContain('handed control back');
    expect(textOf(resumed)).toContain('Balance: 40 EUR.');
    expect(tasks.get('task-1')!.status).toBe('done');
  });

  it('pauses when the turn is stopped', async () => {
    const turn = cardScope();
    const { tool, tasks } = setup([go('https://a.example/'), { text: 'late' }], { after: () => turn.stop() });
    const outcome = await runTool(tool, { goal: 'Look around' }, 'c1', turn.scope);
    expect(outcome.status).toBe('cancelled');
    expect(textOf(outcome)).toContain('Paused: the user stopped the task.');
    expect(tasks.get('task-1')!.status).toBe('paused');
  });

  it('ends the older open task when a new one starts', async () => {
    let held = false;
    const { tool, tasks } = setup([go('https://a.example/'), { text: 'B done.' }], { after: () => (held = true) });
    await runTool(tool, { goal: 'Task A' }, 'c1', scope({ held: () => held }));
    expect(tasks.get('task-1')!.status).toBe('paused');
    held = false;
    await runTool(tool, { goal: 'Task B' }, 'c2', scope());
    expect(tasks.get('task-1')).toMatchObject({ status: 'cancelled', closed: { why: 'new_task' } });
    expect(tasks.get('task-1')!.history.steps).toEqual([]);
    const refused = await runTool(tool, { goal: 'Go on', continue: 'task-1' }, 'c3', scope());
    expect(refused.success).toBe(false);
    expect(textOf(refused)).toContain('ended when a newer task started');
    // A task of another conversation is not this one's to continue.
    const other = await runTool(tool, { goal: 'Go on', continue: 'task-2' }, 'c4', scope({ conversation: 'topic-1' }));
    expect(textOf(other)).toContain('There is no task task-2 in this conversation');
  });

  it('ends a task idle past the TTL', async () => {
    let now = Date.parse('2026-12-11T10:00:00Z');
    const tasks = tasksOn(undefined, () => now);
    const { tool } = setup([{ text: 'Done.' }, { text: 'Again.' }], { tasks });
    await runTool(tool, { goal: 'Something' }, 'c1', scope());
    now += TASK_IDLE_TTL_MS - 1000;
    expect(tasks.continuable('main', 'browser', 'task-1')).toHaveProperty('task');
    now += 2000;
    const refused = await runTool(tool, { goal: 'More', continue: 'task-1' }, 'c2', scope());
    expect(textOf(refused)).toContain('minutes without activity');
    expect(tasks.get('task-1')!.closed?.why).toBe('idle');
  });

  it('survives a host restart: a task left running is paused, and can still be continued', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'mose-tasks-')), 'transcript.db');
    const before = new TranscriptStore(file);
    const tasks = tasksOn(before);
    const task = tasks.begin(tasks.start('main', 'browser', 'Goal: Read a.example'));
    tasks.step(task, [
      {
        role: 'assistant',
        content: [
          { type: 'tool-call', toolCallId: 'x1', toolName: 'browser_navigate', input: { url: 'https://a.example/' } },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'x1',
            toolName: 'browser_navigate',
            output: { type: 'text', value: '{"url":"https://a.example/"}' },
          },
        ],
      },
    ]);
    before.close();
    const after = new TranscriptStore(file);
    const restarted = tasksOn(after);
    expect(restarted.get('task-1')).toMatchObject({ status: 'paused', goal: 'Goal: Read a.example' });
    const { tool, scripted } = setup([{ text: 'Read it.' }], { tasks: restarted });
    const outcome = await runTool(tool, { goal: 'Go on', continue: 'task-1' }, 'c1', scope());
    expect(promptOf(scripted.calls[0]!)).toContain('x1');
    expect(textOf(outcome)).toContain('Task task-1 is done.');
    // Deleting the conversation deletes its tasks.
    after.deleteConversation('main');
    expect(restarted.get('task-1')).toBeUndefined();
    after.close();
  });

  it('keeps the newest steps verbatim and folds older ones, never storing screenshots or whole pages', async () => {
    const script = Array.from({ length: 6 }, (_, i) => go(`https://a.example/${i}`));
    const { tool, tasks } = setup([...script, { text: 'Read six pages.' }], { maxSteps: 10 });
    await runTool(tool, { goal: 'Read the pages' }, 'c1', scope());
    const task = tasks.get('task-1')!;
    // 6 tool steps and the report: the newest KEEP_STEPS kept, the rest one line each in the note.
    expect(task.history.steps).toHaveLength(KEEP_STEPS);
    expect(task.history.note.split('\n')).toHaveLength(7 - KEEP_STEPS);
    expect(task.history.note).toContain('browser_navigate {"url":"https://a.example/0"}');
    const json = JSON.stringify(task);
    expect(json).not.toContain(PNG.slice(0, 200));
    expect(json).not.toContain('x'.repeat(OUTPUT_MAX + 1));
    expect(json).toContain(IMAGE_REMOVED);
  });
});

describe('task history compaction', () => {
  const step = (i: number): ModelMessage[] => [
    {
      role: 'assistant',
      content: [
        { type: 'text', text: `Step ${i}` },
        { type: 'tool-call', toolCallId: `c${i}`, toolName: 'browser_snapshot', input: {} },
      ],
    },
    {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: `c${i}`,
          toolName: 'browser_snapshot',
          output: {
            type: 'content',
            value: [
              { type: 'text', text: `page ${i} ${'y'.repeat(5000)}` },
              { type: 'file-data', data: PNG, mediaType: 'image/png' } as never,
            ],
          },
        },
      ],
    },
  ];

  it('folds older steps into one line each, keeps tool calls paired with their results, and bounds the note', () => {
    let history = emptyHistory();
    for (let i = 0; i < 7; i++) history = addStep(history, step(i));
    expect(history.steps).toHaveLength(KEEP_STEPS);
    expect(history.steps[0]![0]).toMatchObject({ role: 'assistant' });
    expect(history.steps[0]![1]).toMatchObject({ role: 'tool' });
    expect(history.note.split('\n')).toEqual([
      expect.stringMatching(/^- said: Step 0; browser_snapshot \{\}; → page 0 y+… \[clipped\]$/),
      expect.stringContaining('Step 1'),
      expect.stringContaining('Step 2'),
    ]);
    const kept = JSON.stringify(history.steps);
    expect(kept).not.toContain(PNG.slice(0, 100));
    expect(kept).toContain('[clipped]');
    for (let i = 7; i < 200; i++) history = addStep(history, step(i));
    expect(history.note.length).toBeLessThanOrEqual(NOTE_MAX);
    expect(history.note.split('\n')[0]).toBe('- (earlier steps left out)');
    expect(history.note).toContain(`Step ${199 - KEEP_STEPS}`);
  });

  it('starts a run with the goal, its addenda and the note, then the kept steps', () => {
    let history = emptyHistory();
    for (let i = 0; i < 5; i++) history = addStep(history, step(i));
    const messages = runMessages({ goal: 'Goal: read', addenda: ['also prices'], history });
    expect(messages).toHaveLength(1 + KEEP_STEPS * 2);
    const opening = JSON.stringify(messages[0]);
    expect(opening).toContain('Goal: read');
    expect(opening).toContain('- also prices');
    expect(opening).toContain('Step 0');
    expect(messages[1]).toMatchObject({ role: 'assistant' });
  });
});
