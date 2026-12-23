// The ChatGPT plan's usage limits, for Settings → Usage: how much of each window (5 hours, a week) is used, when it
// resets, and the plan's extra credits. Read over HTTP from the backend's usageUrl with the account's token (the old
// Codex app-server's rate-limit snapshot, in the same shape). The answer is not a published API: every field is read
// defensively, and a window without its length is left out rather than guessed.

import { ChatGptAuthError } from './auth/tokens.ts';
import type { ChatGptSession } from './session.ts';

/** One limit window. */
export interface PlanWindow {
  /** 0–100 (more once over). */
  usedPercent: number;
  /** 300: 5 hours, 10080: a week. */
  windowMinutes: number;
  /** Epoch seconds. */
  resetsAt?: number;
}

export interface PlanLimits {
  /** plus, pro, business… as the backend names it. */
  planType?: string;
  /** The shorter window (5 hours). */
  primary?: PlanWindow;
  /** The longer window (a week); a plan may have only the primary one. */
  secondary?: PlanWindow;
  /** Credits used once a limit is reached. balance: as the backend writes it. */
  credits?: { hasCredits: boolean; unlimited: boolean; balance?: string };
  /** Set while a limit is reached: which one, as the backend names it ('rate_limit' when it names none). */
  reachedType?: string;
  /** ISO time the limits were read. */
  updatedAt: string;
}

/** A read not answered in this long fails. */
export const PLAN_LIMITS_TIMEOUT_MS = 15_000;

/** A read of the limits that failed; its message names the HTTP status, never a token. */
export class PlanLimitsError extends Error {}

const objectOf = (value: unknown) =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
const numberOf = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
const textOf = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

function windowFrom(value: unknown, nowSeconds: number): PlanWindow | undefined {
  const window = objectOf(value);
  const usedPercent = numberOf(window?.used_percent);
  const seconds = numberOf(window?.limit_window_seconds);
  if (usedPercent === undefined || seconds === undefined || seconds <= 0) return undefined;
  const after = numberOf(window?.reset_after_seconds);
  const resetsAt = numberOf(window?.reset_at) ?? (after === undefined ? undefined : Math.round(nowSeconds + after));
  return { usedPercent, windowMinutes: Math.round(seconds / 60), ...(resetsAt === undefined ? {} : { resetsAt }) };
}

function creditsFrom(value: unknown): PlanLimits['credits'] {
  const credits = objectOf(value);
  if (typeof credits?.has_credits !== 'boolean' || typeof credits.unlimited !== 'boolean') return undefined;
  const raw = credits.balance;
  const balance = typeof raw === 'number' && Number.isFinite(raw) ? String(raw) : textOf(raw);
  return { hasCredits: credits.has_credits, unlimited: credits.unlimited, ...(balance ? { balance } : {}) };
}

/** The limits in the backend's answer at `now` (epoch ms); what is missing or malformed is left out. */
export function planLimitsFrom(answer: unknown, now: number): PlanLimits {
  const body = objectOf(answer);
  const rateLimit = objectOf(body?.rate_limit);
  const primary = windowFrom(rateLimit?.primary_window, now / 1000);
  const secondary = windowFrom(rateLimit?.secondary_window, now / 1000);
  const credits = creditsFrom(body?.credits);
  const planType = textOf(body?.plan_type);
  // A string or an object naming it in `type`; a limit reached without a name is 'rate_limit'.
  const reached = body?.rate_limit_reached_type;
  const reachedType =
    textOf(reached) ?? textOf(objectOf(reached)?.type) ?? (rateLimit?.limit_reached === true ? 'rate_limit' : '');
  return {
    ...(planType ? { planType } : {}),
    ...(primary ? { primary } : {}),
    ...(secondary ? { secondary } : {}),
    ...(credits ? { credits } : {}),
    ...(reachedType ? { reachedType } : {}),
    updatedAt: new Date(now).toISOString(),
  };
}

/**
 * GET the backend's usageUrl as the signed-in account (refreshed once more when the token is refused). Throws
 * ChatGptAuthError when signed out, PlanLimitsError when the backend has no usageUrl or does not answer.
 */
export async function readPlanLimits(
  session: ChatGptSession,
  options: { now?: () => number; timeoutMs?: number } = {},
): Promise<PlanLimits> {
  const url = session.backend.usageUrl;
  if (!url) throw new PlanLimitsError(`${session.backend.name} has no usage limits to read`);
  const now = options.now ?? Date.now;
  const send = async (force: boolean) => {
    const { accessToken, accountId } = await session.credentials(force);
    try {
      return await session.fetch(url, {
        headers: {
          authorization: `Bearer ${accessToken}`,
          'chatgpt-account-id': accountId,
          accept: 'application/json',
        },
        redirect: 'error',
        signal: AbortSignal.timeout(options.timeoutMs ?? PLAN_LIMITS_TIMEOUT_MS),
      });
    } catch {
      throw new PlanLimitsError('ChatGPT usage limits: no answer');
    }
  };
  let response = await send(false);
  if (response.status === 401) {
    await response.body?.cancel().catch(() => {});
    response = await send(true);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    if (response.status === 401) throw new ChatGptAuthError('expired', 'usage limits refused');
    throw new PlanLimitsError(`ChatGPT usage limits: HTTP ${response.status}`);
  }
  const body: unknown = await response.json().catch(() => undefined);
  if (!objectOf(body)) throw new PlanLimitsError('ChatGPT usage limits: not JSON');
  return planLimitsFrom(body, now());
}
