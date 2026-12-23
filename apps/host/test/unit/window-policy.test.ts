// When a conversation moves to a new context window: every threshold of the pure policy,
// and its MOSE_CTX_* configuration.
import { describe, expect, it } from 'vitest';
import {
  decideWindow,
  defaultWindowPolicy,
  type PolicyPoint,
  type WindowPolicyState,
  windowPolicyConfig,
} from '../../src/chat/window-policy.ts';

const base: WindowPolicyState = {
  idleSince: 0,
  turnRunning: false,
  used: 30_000,
  window: 100_000,
  prepared: false,
  fuse: false,
};

describe('the window policy', () => {
  it.each([
    ['before prepare boundary', 19.999, {}, 'timer', { action: 'none' }],
    ['prepare boundary', 20, {}, 'timer', { action: 'prepare' }],
    ['below minimum', 40, { used: 29_999 }, 'userSend', { action: 'none' }],
    ['prepared idle timer does not rotate', 30, { prepared: true }, 'timer', { action: 'none' }],
    ['early return retains window', 29.999, { prepared: true }, 'userSend', { action: 'none' }],
    ['idle boundary prepared', 30, { prepared: true }, 'userSend', { action: 'rotate', reason: 'idle' }],
    ['idle boundary without a summary', 30, {}, 'userSend', { action: 'rotate', reason: 'idle' }],
    ['future idle timestamp', -1, {}, 'timer', { action: 'none' }],
    ['no idle timestamp', 40, { idleSince: undefined }, 'timer', { action: 'none' }],
    [
      'below soft',
      0,
      { used: 49_999, lastTurnUsage: { used: 49_999, window: 100_000 } },
      'turnEnd',
      { action: 'none' },
    ],
    ['soft only by the usage at turn end', 0, { used: 50_000 }, 'timer', { action: 'none' }],
    [
      'soft boundary',
      0,
      { used: 50_000, lastTurnUsage: { used: 50_000, window: 100_000 } },
      'turnEnd',
      { action: 'prepare' },
    ],
    [
      'soft ready',
      0,
      { used: 50_000, prepared: true, lastTurnUsage: { used: 50_000, window: 100_000 } },
      'timer',
      { action: 'rotateBeforeNextTurn', reason: 'soft' },
    ],
    [
      'soft next turn without summary',
      0,
      { lastTurnUsage: { used: 50_000, window: 100_000 } },
      'userSend',
      { action: 'rotate', reason: 'soft' },
    ],
    ['below hard', 0, { used: 69_999 }, 'userSend', { action: 'none' }],
    ['hard boundary', 0, { used: 70_000 }, 'turnEnd', { action: 'rotateBeforeNextTurn', reason: 'hard' }],
    ['hard next turn', 0, { used: 70_000 }, 'userSend', { action: 'rotate', reason: 'hard' }],
    [
      'fuse without usage',
      0,
      { used: 0, window: 0, fuse: true },
      'turnEnd',
      { action: 'rotateBeforeNextTurn', reason: 'fuse' },
    ],
    ['fuse takes precedence', 40, { used: 90_000, fuse: true }, 'userSend', { action: 'rotate', reason: 'fuse' }],
    ['unknown denominator', 0, { used: 90_000, window: 0 }, 'turnEnd', { action: 'none' }],
  ] as const)('%s', (_name, minutes, changes, point, decision) => {
    expect(decideWindow(minutes * 60_000, { ...base, ...changes }, point)).toEqual(decision);
  });

  it.each(['timer', 'turnEnd', 'userSend'] as PolicyPoint[])('never prepares or rotates mid-turn: %s', point => {
    expect(decideWindow(40 * 60_000, { ...base, used: 90_000, fuse: true, turnRunning: true }, point)).toEqual({
      action: 'none',
    });
  });

  it('keeps the defaults together and takes every MOSE_CTX_* variable and override', () => {
    expect(windowPolicyConfig({})).toEqual(defaultWindowPolicy);
    expect(defaultWindowPolicy).toEqual({
      prepareIdleMinutes: 20,
      rotateIdleMinutes: 30,
      minIdleRotateTokens: 30_000,
      softRatio: 0.5,
      hardRatio: 0.7,
      autoCompactRatio: 0.9,
    });
    const env = {
      MOSE_CTX_PREPARE_IDLE_MINUTES: '10',
      MOSE_CTX_ROTATE_IDLE_MINUTES: '15',
      MOSE_CTX_MIN_IDLE_ROTATE_TOKENS: '2000',
      MOSE_CTX_SOFT_RATIO: '0.4',
      MOSE_CTX_HARD_RATIO: '0.6',
      MOSE_CTX_AUTO_COMPACT_RATIO: '0.8',
    };
    expect(windowPolicyConfig(env)).toEqual({
      prepareIdleMinutes: 10,
      rotateIdleMinutes: 15,
      minIdleRotateTokens: 2000,
      softRatio: 0.4,
      hardRatio: 0.6,
      autoCompactRatio: 0.8,
    });
    expect(windowPolicyConfig(env, { softRatio: 0.45 }).softRatio).toBe(0.45);
    expect(decideWindow(10 * 60_000, { ...base, used: 2000 }, 'timer', windowPolicyConfig(env))).toEqual({
      action: 'prepare',
    });
  });

  it.each([
    { MOSE_CTX_SOFT_RATIO: 'bad' },
    { MOSE_CTX_HARD_RATIO: '1.1' },
    { MOSE_CTX_PREPARE_IDLE_MINUTES: '-1' },
    { MOSE_CTX_ROTATE_IDLE_MINUTES: '10' },
    { MOSE_CTX_SOFT_RATIO: '0.8' },
    { MOSE_CTX_AUTO_COMPACT_RATIO: '0.6' },
  ])('rejects malformed or unordered configuration: %j', env => {
    expect(() => windowPolicyConfig(env)).toThrow();
  });
});
