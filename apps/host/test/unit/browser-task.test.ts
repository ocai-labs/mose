// The browser agent (browser/task.ts, browser/turn-tools.ts) and the browser model it runs on (model/providers.ts):
// the browser use, browser_task's nested loop with scripted models (its step cards, report, usage, and
// how it stops), and which tools a turn gets with and without a browser model.
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServerMessage } from '@mose/protocol';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { AgentBrowser, BrowserWaitInfo } from '../../src/browser/agent-browser.ts';
import type { ToolDescriptor } from '../../src/browser/runner-client.ts';
import { BROWSER_AGENT_INSTRUCTIONS, BROWSER_TASK, browserTaskTool } from '../../src/browser/task.ts';
import { browserToolset } from '../../src/browser/turn-tools.ts';
import { TranscriptStore } from '../../src/chat/transcript.ts';
import { HostSignIns } from '../../src/credentials/sign-ins.ts';
import type { ChatGptAccount } from '../../src/model/chatgpt-account.ts';
import type { ModelChoice } from '../../src/model/provider.ts';
import { Providers } from '../../src/model/providers.ts';
import type { TokenUse } from '../../src/model/usage.ts';
import { Pages } from '../../src/server/pages.ts';
import type { WebSocketConnection } from '../../src/server/websocket.ts';
import { DelegatedTasks } from '../../src/tasks/delegated.ts';
import type { HostTool, TurnScope } from '../../src/tools/host-tool.ts';
import { runTool } from '../../src/tools/wrapper.ts';
import { cardScope } from './helpers/card-scope.ts';
import { conversationsHarness, harness } from './helpers/harness.ts';
import { type Script, scriptedModel, until } from './helpers/scripted-model.ts';

const KEY = 'sk-test-0123456789abcdef';
const dir = () => mkdtempSync(join(tmpdir(), 'mose-browser-task-'));
/** Delegated tasks on an in-memory transcript, with ids task-1, task-2, … */
function memoryTasks() {
  let n = 0;
  return new DelegatedTasks({ repo: new TranscriptStore(':memory:').tasks, newId: () => `task-${++n}` });
}
const deepseek = { preset: 'deepseek', baseUrl: 'https://api.deepseek.com', apiKey: KEY };

/** Providers in a new folder, with DeepSeek saved and chatting on deepseek-reasoner. */
function withDeepSeek() {
  const file = join(dir(), 'services.json');
  const store = new Providers({ file, log: () => {} });
  const id = store.add(deepseek);
  store.setUse('chat', { service: id, model: 'deepseek-reasoner' });
  return { store, file, id };
}

describe('the browser model', () => {
  it('is saved as the browser use, read back, and absent unless chosen', () => {
    const { store, file, id } = withDeepSeek();
    expect(store.browser()).toBeUndefined();
    store.setUse('browser', { service: id, model: ' deepseek-chat ' });
    expect(store.state().uses.browser).toEqual({ service: id, model: 'deepseek-chat' });
    expect(store.browser()?.id).toBe('deepseek-chat');
    expect(store.chat()?.id).toBe('deepseek-reasoner');
    expect(JSON.parse(readFileSync(file, 'utf8')).uses.browser).toEqual({ service: id, model: 'deepseek-chat' });
    expect(new Providers({ file, log: () => {} }).browser()?.id).toBe('deepseek-chat');
    // Cleared: "same as chat".
    store.setUse('browser', null);
    expect(store.browser()).toBeUndefined();
  });

  it('is saved apart from the background model, each read back on its own', () => {
    const { store, file, id } = withDeepSeek();
    store.setUse('browser', { service: id, model: 'deepseek-chat' });
    store.setUse('background', { service: id, model: 'deepseek-chat' });
    expect(store.background()?.id).toBe('deepseek-chat');
    expect(new Providers({ file, log: () => {} }).background()?.id).toBe('deepseek-chat');
    expect(() => store.setUse('background', { service: id, model: 'has spaces' })).toThrow(/model/);
    store.setUse('background', null);
    expect(store.background()).toBeUndefined();
    expect(store.browser()?.id).toBe('deepseek-chat');
  });

  it('is refused when no model has that name, and a bad one read back is dropped alone', () => {
    const { store, file, id } = withDeepSeek();
    expect(() => store.setUse('browser', { service: id, model: 'has spaces' })).toThrow(/model/);
    expect(store.chat()?.id).toBe('deepseek-reasoner');
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...saved, uses: { ...saved.uses, browser: { service: id, model: 42 } } }));
    const again = new Providers({ file, log: () => {} });
    expect(again.browser()).toBeUndefined();
    expect(again.chat()?.id).toBe('deepseek-reasoner');
  });

  it('comes and goes with uses.set from a page', () => {
    const { store, id } = withDeepSeek();
    const pages = new Pages({
      conversations: conversationsHarness([]).conversations,
      agentName: () => 'Mose',
      model: () => ({}),
      holder: () => 'none',
      takeover: () => {},
      handBack: () => {},
      sessionActive: () => true,
      providers: store,
      log: () => {},
    });
    const received: ServerMessage[] = [];
    const ws = {
      bufferedBytes: 0,
      onText: (_text: string) => {},
      onBinary: () => {},
      onClose: () => {},
      send: (text: string) => received.push(JSON.parse(text)),
      close() {},
    };
    pages.attach(ws as unknown as WebSocketConnection, 'session');
    ws.onText(JSON.stringify({ t: 'hello', protocol: 1 }));
    const browser = { service: id, model: 'deepseek-chat' };
    ws.onText(JSON.stringify({ t: 'uses.set', requestId: 'u1', use: 'browser', choice: browser }));
    expect(received.at(-1)).toMatchObject({ t: 'services.state', requestId: 'u1', uses: { browser } });
    expect(store.browser()?.id).toBe('deepseek-chat');
    ws.onText(JSON.stringify({ t: 'uses.set', requestId: 'u2', use: 'browser', choice: null }));
    expect(received.at(-1)).toMatchObject({ requestId: 'u2', uses: { chat: { model: 'deepseek-reasoner' } } });
    expect(received.at(-1)).not.toHaveProperty('uses.browser');
    expect(store.browser()).toBeUndefined();
  });

  it('runs on the ChatGPT account for the chatgpt service, only while it is signed in', () => {
    const listeners: (() => void)[] = [];
    const account = {
      signedIn: true,
      subscribe: (listener: () => void) => listeners.push(listener),
      model: (id: string) => ({ account: id }),
    };
    const store = new Providers({
      file: join(dir(), 'services.json'),
      log: () => {},
      chatgpt: account as unknown as ChatGptAccount,
    });
    store.setUse('browser', { service: 'chatgpt', model: 'gpt-5.6-luna' });
    expect(store.browser()).toEqual({ id: 'gpt-5.6-luna', model: { account: 'gpt-5.6-luna' }, service: 'chatgpt' });
    account.signedIn = false;
    for (const listener of listeners) listener();
    expect(store.browser()).toBeUndefined();
  });
});

/** A turn scope that records the step cards (by id) and what each card ended with. */
function recordingScope(options: { held?: () => boolean } = {}) {
  const base = cardScope();
  const started: string[] = [];
  const finished: { id: string; tool: string; status: string; text?: string | undefined }[] = [];
  const scope: TurnScope = {
    ...base.scope,
    heldByUserMessage: () => options.held?.() ?? false,
    cards: {
      start: id => started.push(id),
      finish: (id, tool, outcome) => finished.push({ id, tool, status: outcome.status, text: outcome.text }),
    },
  };
  return { scope, started, finished, stop: base.stop };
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

function task(script: Script[], options: { tools?: HostTool[]; wait?: () => BrowserWaitInfo | undefined } = {}) {
  const scripted = scriptedModel(script);
  const used: { turnId: string; usage: TokenUse }[] = [];
  const tool = browserTaskTool({
    model: { id: 'browser-model', model: scripted.model } as ModelChoice,
    tools: options.tools ?? [navigate()],
    tasks: memoryTasks(),
    contextBudget: 100_000,
    waitingIn: () => options.wait?.(),
    modelUsed: (turnId, usage) => used.push({ turnId, usage }),
    maxSteps: 3,
  });
  return { tool, scripted, used };
}

const go = (url: string) => ({ tools: [{ name: 'browser_navigate', input: { url } }] });
const textOf = (outcome: { content: { type: string; text?: string }[] }) =>
  outcome.content.map(part => part.text ?? '').join('');

describe('browser_task', () => {
  it('runs the browser agent on its own model and tools, shows its steps under the call, and reports back', async () => {
    const { tool, scripted, used } = task([
      go('https://a.example/'),
      { tools: [{ name: 'task_report', input: { findings: [{ fact: 'The price is 12 USD.' }] } }] },
    ]);
    const turn = recordingScope();
    const outcome = await runTool(tool, { goal: 'Find the price', startUrl: 'https://a.example/' }, 'c1', turn.scope);
    expect(outcome.success).toBe(true);
    expect(textOf(outcome)).toBe(
      'Findings (facts the browser agent read on pages):\n- The price is 12 USD. ' +
        '(https://a.example/)\n\nLast page: https://a.example/\n\nTask task-1 is done. To follow up on it ' +
        'with what the browser agent already saw, call browser_task with continue: "task-1".',
    );
    // The browser_task card first, then its nested steps under the call's id (task_report's is quiet on the page).
    expect(turn.started).toEqual(['c1', 'c1.call-1-0', 'c1.call-2-0']);
    expect(turn.finished.map(card => [card.id, card.status])).toEqual([
      ['c1.call-1-0', 'done'],
      ['c1.call-2-0', 'done'],
      ['c1', 'done'],
    ]);
    // Filing the report ends the run: no model call after it.
    expect(scripted.calls).toHaveLength(2);
    const first = scripted.calls[0]!;
    expect(first.tools).toEqual(['browser_navigate', 'record_findings', 'task_report']);
    expect(first.prompt[0]).toMatchObject({ role: 'system', content: BROWSER_AGENT_INSTRUCTIONS });
    expect(JSON.stringify(first.prompt[1])).toContain('Goal: Find the price');
    expect(JSON.stringify(first.prompt[1])).toContain('Start at: https://a.example/');
    // Each of its model calls counts with the turn.
    expect(used.map(row => [row.turnId, row.usage.input])).toEqual([
      ['t1', 100],
      ['t1', 200],
    ]);
  });

  it('stops after a call that leaves the browser waiting for the user, and says so', async () => {
    let wait: BrowserWaitInfo | undefined;
    const { tool, scripted } = task([go('https://bank.example/')], {
      tools: [navigate(() => (wait = { reason: 'captcha', text: 'The site asks for a human check (CAPTCHA)' }))],
      wait: () => wait,
    });
    const turn = recordingScope();
    const outcome = await runTool(tool, { goal: 'Check the balance' }, 'c1', turn.scope);
    expect(scripted.calls).toHaveLength(1);
    expect(outcome.status).toBe('user_turn');
    expect(textOf(outcome)).toContain('The browser now waits for the user: The site asks for a human check (CAPTCHA)');
    expect(turn.finished.at(-1)).toMatchObject({ id: 'c1', status: 'user_turn' });
  });

  it('hands back to the chat agent when a new user message waits', async () => {
    let held = false;
    const { tool, scripted } = task([go('https://a.example/'), { text: 'never asked' }], {
      tools: [navigate(() => (held = true))],
    });
    const outcome = await runTool(tool, { goal: 'Look around' }, 'c1', recordingScope({ held: () => held }).scope);
    expect(scripted.calls).toHaveLength(1);
    expect(outcome.success).toBe(true);
    expect(textOf(outcome)).toContain('the user sent a new message');
  });

  it('makes its last step a report with no tool calls, and says the goal may be unfinished', async () => {
    const { tool, scripted } = task([go('https://a.example/1'), go('https://a.example/2'), { text: 'Got halfway.' }]);
    const outcome = await runTool(tool, { goal: 'Read everything' }, 'c1', recordingScope().scope);
    expect(scripted.calls).toHaveLength(3);
    expect(scripted.calls[2]!.toolChoice).toEqual({ type: 'none' });
    expect(textOf(outcome)).toContain('Got halfway.');
    expect(textOf(outcome)).toContain('Last page: https://a.example/2');
    expect(textOf(outcome)).toContain('step limit');
  });

  it('ends as cancelled when the turn is stopped', async () => {
    const turn = recordingScope();
    const { tool } = task([go('https://a.example/'), { text: 'late' }], { tools: [navigate(() => turn.stop())] });
    const outcome = await runTool(tool, { goal: 'Look around' }, 'c1', turn.scope);
    expect(outcome.status).toBe('cancelled');
    expect(textOf(outcome)).toContain('the user stopped the task');
  });

  it('shows its steps in the conversation right after the browser_task card, and only the chat agent speaks', async () => {
    const browserModel = scriptedModel([go('https://a.example/'), { text: 'Opened a.example.' }]);
    const tool = browserTaskTool({
      model: { id: 'browser-model', model: browserModel.model } as ModelChoice,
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
    const shown = h.store
      .page()
      .items.map(item => (item.kind === 'tool' ? `${item.tool}:${item.presentation?.status}` : item.kind));
    expect(shown).toEqual(['user', 'browser_task:done', 'browser_navigate:done', 'agent']);
    // The chat agent read the report as the tool's result.
    expect(JSON.stringify(h.scripted.calls[1]!.prompt)).toContain('Opened a.example.');
  });
});

describe('the tools a turn gets', () => {
  const descriptors: ToolDescriptor[] = [
    { name: 'browser_navigate', description: 'Open a page.', inputSchema: { type: 'object', properties: {} } },
  ] as ToolDescriptor[];

  function toolset(browserModel: ModelChoice | undefined, runnerTools = descriptors) {
    const signIns = new HostSignIns({ stateDir: dir(), envKey: undefined, log: () => {} });
    const browser = { waitingIn: () => undefined, call: async () => ({ success: true, content: [] }) };
    return browserToolset({
      browser: browser as unknown as AgentBrowser,
      signIns,
      parts: {
        runner: { tools: runnerTools },
        providers: { browser: () => browserModel, contextWindow: () => undefined },
        config: { model: { contextWindow: 128_000, contextBudget: 100_000, budgetSet: true } },
      },
      usage: { record: () => {} },
      tasks: memoryTasks(),
    });
  }

  it('gives the chat agent the browser tools without a browser model, and browser_task with one', async () => {
    const names = (tools: HostTool[]) => tools.map(tool => tool.name);
    expect(names(toolset(undefined)())).toEqual([
      'browser_navigate',
      'credentials_list',
      'browser_login',
      'ui_request',
    ]);
    const model = { id: 'browser-model', model: scriptedModel([]).model } as ModelChoice;
    expect(names(toolset(model)())).toEqual([BROWSER_TASK, 'ui_request']);
    // No browser yet: nothing to delegate to.
    expect(names(toolset(model, [])())).toEqual(['ui_request']);
  });

  it("hands the browser agent the browser's tools and signing in", async () => {
    const scripted = scriptedModel([{ text: 'Nothing to do.' }]);
    const [task] = toolset({ id: 'browser-model', model: scripted.model } as ModelChoice)();
    await runTool(task!, { goal: 'Nothing' }, 'c1', recordingScope().scope);
    await until(() => scripted.calls.length > 0);
    expect(scripted.calls[0]!.tools).toEqual([
      'browser_navigate',
      'credentials_list',
      'browser_login',
      'ui_request',
      'record_findings',
      'task_report',
    ]);
  });
});
