// When a conversation moves to a new context window, as a pure function of its state:
// - idle: only a window of at least 30k tokens; 20 minutes idle prepares the summary, 30 minutes rotates before the
//   next turn;
// - soft (50%, by the usage when the last turn ended): prepares between turns, rotates before the next turn (which
//   waits for the summary when it is not ready);
// - hard (70%, by the current usage): rotates before the next turn;
// - fuse: fitToBudget dropped messages, or a step used 90% of the window: rotates before the next turn.
// Timers and turn ends only prepare; rotation happens only before a turn starts, never mid-turn.

export interface WindowPolicyConfig {
  prepareIdleMinutes: number;
  rotateIdleMinutes: number;
  minIdleRotateTokens: number;
  softRatio: number;
  hardRatio: number;
  /**
   * The fuse: a step whose input reaches this share of the window rotates before the next turn
   * (MOSE_CTX_AUTO_COMPACT_RATIO).
   */
  autoCompactRatio: number;
}

export const defaultWindowPolicy: Readonly<WindowPolicyConfig> = Object.freeze({
  prepareIdleMinutes: 20,
  rotateIdleMinutes: 30,
  minIdleRotateTokens: 30_000,
  softRatio: 0.5,
  hardRatio: 0.7,
  autoCompactRatio: 0.9,
});

export type RotationReason = 'idle' | 'soft' | 'hard' | 'fuse';
/** timer: the maintenance clock; turnEnd: a turn just ended; userSend: a turn (user- or host-started) is to start. */
export type PolicyPoint = 'timer' | 'turnEnd' | 'userSend';

export interface WindowPolicyState {
  /** When the last turn ended (ms); undefined: no turn yet. */
  idleSince?: number | undefined;
  turnRunning: boolean;
  /** Input tokens of the window's latest model step. */
  used: number;
  /** The model's context window in tokens; 0: unknown. */
  window: number;
  /** The usage when the last turn ended. */
  lastTurnUsage?: { used: number; window: number } | undefined;
  /** A summary covering everything in the window is ready. */
  prepared: boolean;
  /** fitToBudget dropped messages, or a step reached the fuse ratio. */
  fuse: boolean;
}

export type WindowDecision =
  | { action: 'none' | 'prepare' }
  | { action: 'rotate' | 'rotateBeforeNextTurn'; reason: RotationReason };

/** Pure policy: timers and turn ends prepare (or mark a rotation due); only the start of a turn rotates. */
export function decideWindow(
  now: number,
  state: WindowPolicyState,
  point: PolicyPoint,
  config: Readonly<WindowPolicyConfig> = defaultWindowPolicy,
): WindowDecision {
  if (state.turnRunning) return { action: 'none' };
  const ratio = state.window > 0 ? state.used / state.window : 0;
  const ended = state.lastTurnUsage;
  const endedRatio = ended && ended.window > 0 ? ended.used / ended.window : 0;
  const due = (reason: RotationReason): WindowDecision => ({
    action: point === 'userSend' ? 'rotate' : 'rotateBeforeNextTurn',
    reason,
  });
  if (state.fuse) return due('fuse');
  if (ratio >= config.hardRatio) return due('hard');
  if (endedRatio >= config.softRatio) {
    if (point === 'userSend') return due('soft');
    return state.prepared ? due('soft') : { action: 'prepare' };
  }
  const idle = state.idleSince === undefined ? 0 : Math.max(0, now - state.idleSince) / 60_000;
  if (state.used >= config.minIdleRotateTokens) {
    if (point === 'userSend' && idle >= config.rotateIdleMinutes) return due('idle');
    if (idle >= config.prepareIdleMinutes && !state.prepared) return { action: 'prepare' };
  }
  return { action: 'none' };
}

/** The thresholds from MOSE_CTX_* (e.g. MOSE_CTX_SOFT_RATIO), overrides first; malformed or unordered values throw. */
export function windowPolicyConfig(
  env: Record<string, string | undefined> = process.env,
  overrides: Partial<WindowPolicyConfig> = {},
): WindowPolicyConfig {
  const result = { ...defaultWindowPolicy };
  for (const key of Object.keys(result) as (keyof WindowPolicyConfig)[]) {
    const name = `MOSE_CTX_${key.replace(/[A-Z]/g, letter => `_${letter}`).toUpperCase()}`;
    const raw = overrides[key] ?? (env[name] === undefined ? result[key] : Number(env[name]));
    if (!Number.isFinite(raw) || raw <= 0 || (key.endsWith('Ratio') && raw > 1)) throw new Error(`Invalid ${name}`);
    result[key] = raw;
  }
  if (
    result.prepareIdleMinutes > result.rotateIdleMinutes ||
    result.softRatio > result.hardRatio ||
    result.hardRatio > result.autoCompactRatio
  )
    throw new Error('Context thresholds must be ordered');
  return result;
}
