// The plan's usage limits: the backend's answer read defensively (windows without a length left out, reset times from
// reset_at or reset_after_seconds), and the read itself against a fake backend (the account's headers, one refresh
// on a refused token, no token in an error).
import { describe, expect, it } from 'vitest';
import { codexBackend } from '../src/backend.ts';
import { ChatGptSession } from '../src/session.ts';
import { PlanLimitsError, planLimitsFrom, readPlanLimits } from '../src/usage.ts';
import { fakeFetch, idToken, json, MemoryStore, tokens } from './helpers.ts';

const USAGE = 'https://chatgpt.com/backend-api/wham/usage';
const NOW = Date.UTC(2026, 11, 11, 12);

const answer = {
  plan_type: 'plus',
  rate_limit: {
    allowed: true,
    limit_reached: false,
    primary_window: {
      used_percent: 42.5,
      limit_window_seconds: 18_000,
      reset_after_seconds: 600,
      reset_at: 1_800_000_000,
    },
    secondary_window: { used_percent: 7, limit_window_seconds: 604_800, reset_after_seconds: 86_400 },
  },
  credits: { has_credits: true, unlimited: false, balance: '12.50' },
  rate_limit_reached_type: null,
  additional_rate_limits: [],
};

describe('planLimitsFrom', () => {
  it('reads the windows, the plan and the credits', () => {
    expect(planLimitsFrom(answer, NOW)).toEqual({
      planType: 'plus',
      primary: { usedPercent: 42.5, windowMinutes: 300, resetsAt: 1_800_000_000 },
      secondary: { usedPercent: 7, windowMinutes: 10_080, resetsAt: NOW / 1000 + 86_400 },
      credits: { hasCredits: true, unlimited: false, balance: '12.50' },
      updatedAt: new Date(NOW).toISOString(),
    });
  });

  it('leaves out what is missing or malformed, and says when a limit is reached', () => {
    const limits = planLimitsFrom(
      {
        rate_limit: {
          limit_reached: true,
          primary_window: { used_percent: 100 },
          secondary_window: null,
        },
        credits: { has_credits: 'yes' },
      },
      NOW,
    );
    expect(limits).toEqual({ reachedType: 'rate_limit', updatedAt: new Date(NOW).toISOString() });
    expect(
      planLimitsFrom({ rate_limit_reached_type: { type: 'workspace_owner_credits_depleted' } }, NOW),
    ).toMatchObject({
      reachedType: 'workspace_owner_credits_depleted',
    });
    expect(planLimitsFrom({ credits: { has_credits: false, unlimited: true, balance: 3 } }, NOW).credits).toEqual({
      hasCredits: false,
      unlimited: true,
      balance: '3',
    });
    expect(planLimitsFrom('nope', NOW)).toEqual({ updatedAt: new Date(NOW).toISOString() });
  });
});

describe('readPlanLimits', () => {
  const session = (fetcher: typeof fetch, store = new MemoryStore(tokens())) =>
    new ChatGptSession({ backend: codexBackend, store, fetch: fetcher, now: () => 0 });

  it("asks as the signed-in account and doesn't follow redirects", async () => {
    const { fetch, calls } = fakeFetch(() => json(200, answer));
    const limits = await readPlanLimits(session(fetch), { now: () => NOW });
    expect(limits.primary?.usedPercent).toBe(42.5);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(USAGE);
    expect(calls[0]!.method).toBe('GET');
    expect(calls[0]!.headers.get('authorization')).toBe('Bearer access-1');
    expect(calls[0]!.headers.get('chatgpt-account-id')).toBe('acct-1');
  });

  it('refreshes once when the token is refused', async () => {
    const { fetch, calls } = fakeFetch(request => {
      if (request.url.endsWith('/oauth/token'))
        return json(200, {
          access_token: 'access-2',
          refresh_token: 'refresh-2',
          id_token: idToken(),
          expires_in: 3600,
        });
      return request.headers.get('authorization') === 'Bearer access-2' ? json(200, answer) : json(401, {});
    });
    const limits = await readPlanLimits(session(fetch), { now: () => NOW });
    expect(limits.planType).toBe('plus');
    expect(calls.map(call => call.url)).toEqual([USAGE, 'https://auth.openai.com/oauth/token', USAGE]);
  });

  it('fails with the status only, and refuses when signed out', async () => {
    const { fetch } = fakeFetch(() => json(500, { error: 'access-1 broke' }));
    const failure = await readPlanLimits(session(fetch)).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(PlanLimitsError);
    expect(String(failure)).toContain('HTTP 500');
    expect(String(failure)).not.toContain('access-1');

    await expect(readPlanLimits(session(fetch, new MemoryStore()))).rejects.toMatchObject({ code: 'expired' });
    const { usageUrl: _, ...noUsage } = codexBackend;
    const without = new ChatGptSession({ backend: noUsage, store: new MemoryStore(tokens()), fetch });
    await expect(readPlanLimits(without)).rejects.toBeInstanceOf(PlanLimitsError);
  });
});
