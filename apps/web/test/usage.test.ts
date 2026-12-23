import { describe, expect, it } from 'vitest';
import {
  cacheRatio,
  creditsLabel,
  formatTokens,
  planLabel,
  quotaWindows,
  resetLabel,
  windowLabel,
} from '@/lib/usage.ts';

describe('usage wording', () => {
  it('formats token counts compactly', () => {
    expect(formatTokens(950)).toBe('950');
    expect(formatTokens(12_300)).toBe('12.3K');
    expect(formatTokens(4_560_000)).toBe('4.56M');
    expect(formatTokens(2_000_000_000)).toBe('2B');
  });

  it('gives the share of input served from the cache, or nothing without input', () => {
    expect(cacheRatio({ input: 200, cached: 150, output: 10, reasoning: 0, turns: 1 })).toBe(0.75);
    expect(cacheRatio({ input: 0, cached: 0, output: 0, reasoning: 0, turns: 0 })).toBeNull();
  });
});

describe('plan limit wording', () => {
  const now = Date.UTC(2026, 11, 11, 12);
  const at = (ms: number) => (now + ms) / 1000;

  it('names plans and windows', () => {
    expect(planLabel('plus')).toBe('Plus');
    expect(planLabel('business_plus')).toBe('Business plus');
    expect(windowLabel(300)).toBe('5 hours');
    expect(windowLabel(10_080)).toBe('Weekly');
    expect(windowLabel(60)).toBe('1 hour');
    expect(windowLabel(2880)).toBe('2 days');
    expect(windowLabel(45)).toBe('45 minutes');
  });

  it('counts down to near resets and dates far ones', () => {
    expect(resetLabel(undefined, now)).toBe('');
    expect(resetLabel(at(-1000), now)).toBe('Resetting soon');
    expect(resetLabel(at(60_000), now)).toBe('Resets in 1 minute');
    expect(resetLabel(at(25 * 60_000), now)).toBe('Resets in 25 minutes');
    expect(resetLabel(at(3 * 3_600_000), now)).toBe('Resets in 3 hours');
    expect(resetLabel(at(3 * 86_400_000), now, 'UTC')).toMatch(/^Resets at 12\/14/);
  });

  it('lists the windows the plan has and words its credits', () => {
    const primary = { usedPercent: 10, windowMinutes: 300 };
    expect(quotaWindows({ primary, updatedAt: 'x' })).toEqual([primary]);
    expect(quotaWindows(undefined)).toEqual([]);
    expect(creditsLabel({ hasCredits: true, unlimited: true })).toBe('Unlimited');
    expect(creditsLabel({ hasCredits: true, unlimited: false, balance: '12.50' })).toBe('Balance 12.50');
    expect(creditsLabel({ hasCredits: false, unlimited: false })).toBe('None');
  });
});
