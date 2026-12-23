// Everything the host reads from its environment, in one place.
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { type WindowPolicyConfig, windowPolicyConfig } from './chat/window-policy.ts';

export interface HostConfig {
  /** State directory: transcript.db, account.json, memory/ (/data in the container). */
  stateDir: string;
  /** The password vault's key (MOSE_VAULT_KEY, base64 of 32 bytes); absent: <stateDir>/vault.key, made once. */
  vaultKey?: string;
  port: number;
  listen: string;
  /** In Docker (MOSE_PUBLISHED_ON, from compose.yaml): the computer's address the port is published on. */
  publishedOn?: string;
  /** In Docker with LAN access (MOSE_LAN_HOSTS, filled in by docker-up.mjs): the Host names, with the published port,
   * other devices reach this computer by (its LAN addresses, <name>.local). Empty: this computer only. */
  lanHosts: string[];
  /** Where the ChatGPT sign-in's callback (port 1455) listens: MOSE_CHATGPT_CALLBACK_HOST, 127.0.0.1 by default;
   * 0.0.0.0 in the container, whose port 1455 is published to the computer's 127.0.0.1 only. */
  chatgptCallbackHost: string;
  /** This checkout, as the host process sees it. */
  repoRoot: string;
  webDist: string;
  /** The box stack: Compose project and file. */
  box: { project: string; composeFile: string; daemonRepo: string | undefined };
  model: {
    id: string;
    /** The model for hidden background calls (topic titles…); undefined: the chat model. */
    backgroundId: string | undefined;
    gatewayKey: string | undefined;
    /** A model's context window when its service's list does not say (MOSE_CONTEXT_WINDOW; contextSize). */
    contextWindow: number;
    contextBudget: number;
    /** MOSE_CONTEXT_BUDGET was given: it holds for every model, instead of 85% of the model's window. */
    budgetSet: boolean;
  };
  /** When a conversation moves to a new context window (MOSE_CTX_*, chat/window-policy.ts). */
  window: WindowPolicyConfig;
  /** Turns that may run at once outside the main chat; more wait for a slot. */
  maxTopicTurns: number;
  /** The shortest interval a recurring task may have, in minutes (MOSE_SCHEDULE_MIN_INTERVAL; lower only to try it). */
  scheduleMinInterval?: number;
  /** Skip starting the box (tests, or a box someone else runs). */
  boxUp: boolean;
  /** MOSE_TRACE_DIR: each conversation's model calls and page events also go to <dir>/<conversation>.jsonl. */
  traceDir?: string;
}

export const DEFAULT_MODEL = 'deepseek/deepseek-v4.1-flash';

const number = (value: string | undefined, fallback: number) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

/** Comma-separated host[:port] names, lowercased; anything else in the list is dropped. */
export function hostList(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map(name => name.trim().toLowerCase())
    .filter(name => /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/.test(name));
}

/** What the host sends a model at most: MOSE_CONTEXT_BUDGET, else 85% of its window. */
const budgetOf = (window: number) => Math.floor(window * 0.85);

/**
 * A model's context window and budget: the window its service's list gives (`listed`), else MOSE_CONTEXT_WINDOW; the
 * budget MOSE_CONTEXT_BUDGET when set, else 85% of that window.
 */
export function contextSize(
  listed: number | undefined,
  model: Pick<HostConfig['model'], 'contextWindow' | 'contextBudget' | 'budgetSet'>,
): { window: number; budget: number } {
  if (!listed) return { window: model.contextWindow, budget: model.contextBudget };
  return { window: listed, budget: model.budgetSet ? model.contextBudget : budgetOf(listed) };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): HostConfig {
  const repoRoot = resolve(import.meta.dirname, '../../..');
  const contextWindow = number(env.MOSE_CONTEXT_WINDOW, 128_000);
  return {
    stateDir: env.MOSE_STATE_DIR ?? join(homedir(), '.mose-next'),
    ...(env.MOSE_VAULT_KEY?.trim() ? { vaultKey: env.MOSE_VAULT_KEY.trim() } : {}),
    port: number(env.MOSE_PORT, 8787),
    listen: env.MOSE_LISTEN ?? '127.0.0.1',
    ...(env.MOSE_PUBLISHED_ON?.trim() ? { publishedOn: env.MOSE_PUBLISHED_ON.trim() } : {}),
    lanHosts: hostList(env.MOSE_LAN_HOSTS),
    chatgptCallbackHost: env.MOSE_CHATGPT_CALLBACK_HOST?.trim() || '127.0.0.1',
    repoRoot,
    webDist: join(repoRoot, 'apps/web/dist'),
    box: {
      project: 'mose-box',
      composeFile: join(repoRoot, 'box/stack/compose.yaml'),
      daemonRepo: env.MOSE_DAEMON_REPO || undefined,
    },
    model: {
      id: env.MOSE_MODEL?.trim() || DEFAULT_MODEL,
      backgroundId: env.MOSE_BACKGROUND_MODEL?.trim() || undefined,
      gatewayKey: env.AI_GATEWAY_API_KEY?.trim() || undefined,
      contextWindow,
      // What the host sends at most; tool outputs are trimmed first (chat/context-budget.ts). Above the 70% hard
      // rotation, so fitToBudget is only the last resort.
      contextBudget: number(env.MOSE_CONTEXT_BUDGET, budgetOf(contextWindow)),
      budgetSet: number(env.MOSE_CONTEXT_BUDGET, 0) > 0,
    },
    window: windowPolicyConfig(env),
    maxTopicTurns: number(env.MOSE_MAX_TOPIC_TURNS, 3),
    scheduleMinInterval: number(env.MOSE_SCHEDULE_MIN_INTERVAL, 15),
    boxUp: env.MOSE_BOX !== 'off',
    ...(env.MOSE_TRACE_DIR?.trim() ? { traceDir: env.MOSE_TRACE_DIR.trim() } : {}),
  };
}
