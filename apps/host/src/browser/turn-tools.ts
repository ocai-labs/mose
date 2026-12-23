// The browser's tools as each turn gets them (app.ts). Without a browser model (Settings → Model), the chat agent
// drives the browser itself: the runner's tools, signing in and ui_request, as before. With one, it gets browser_task
// (task.ts) and ui_request instead, and the browser agent that browser_task runs gets the runner's tools and signing in.
// The choice is read as each turn starts, so a change takes effect at the next turn, like the chat model.
import { contextSize, type HostConfig } from '../config.ts';
import type { HostSignIns } from '../credentials/sign-ins.ts';
import type { Providers } from '../model/providers.ts';
import type { UsageLog } from '../model/usage.ts';
import type { DelegatedTasks } from '../tasks/delegated.ts';
import type { HostTool } from '../tools/host-tool.ts';
import type { AgentBrowser } from './agent-browser.ts';
import type { RunnerClient } from './runner-client.ts';
import { browserTaskTool } from './task.ts';
import { browserTools } from './tools.ts';

/** The request cards' tool (requests/tools.ts): the chat agent keeps it, for its own choice cards. */
const REQUEST_TOOL = 'ui_request';

export interface BrowserToolsetDeps {
  browser: AgentBrowser;
  signIns: HostSignIns;
  /** The host's parts this reads: the runner's tools, the browser model and the context budget. */
  parts: {
    runner: Pick<RunnerClient, 'tools'>;
    providers?: Pick<Providers, 'browser' | 'contextWindow'> | undefined;
    config: { model: Pick<HostConfig['model'], 'contextWindow' | 'contextBudget' | 'budgetSet'> };
  };
  usage: Pick<UsageLog, 'record'>;
  /** The delegated tasks browser_task starts and continues. */
  tasks: DelegatedTasks;
}

/** Signs in through `browser`, and returns the browser's tools for the turn starting now. */
export function browserToolset({ browser, signIns, parts, usage, tasks }: BrowserToolsetDeps): () => HostTool[] {
  signIns.useBrowser(browser);
  return () => {
    const descriptors = parts.runner.tools;
    const ready = descriptors.length > 0;
    const own = [...browserTools(browser, descriptors), ...signIns.tools(ready)];
    const model = parts.providers?.browser();
    if (!model || !ready) return own;
    const task = browserTaskTool({
      model,
      tools: own,
      tasks,
      // The browser model's own window when its service says.
      contextBudget: contextSize(parts.providers?.contextWindow('browser'), parts.config.model).budget,
      waitingIn: conversation => browser.waitingIn(conversation),
      // Counted with the chat turn that started the task, under the browser use.
      modelUsed: (turnId, tokens) =>
        usage.record(tokens, { use: 'browser', service: model.service, model: model.id }, turnId),
    });
    return [task, ...own.filter(tool => tool.name === REQUEST_TOOL)];
  };
}
