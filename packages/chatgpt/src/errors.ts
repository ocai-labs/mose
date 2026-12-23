// The ChatGPT backend's refusals in words a user can act on. The AI SDK puts an error body's `error.message` into the
// error the turn shows, so fetch.ts rewrites the body with these. Only the backend's known error types are read: its
// own message is not passed on (it can name internal details), apart from what the type says.

export interface ChatGptFailure {
  /** For logs and the host: usage-limit, not-included, signed-out, or the backend's type. */
  code: string;
  message: string;
}

const objectOf = (value: unknown) =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;

/** "about 3 hours", "about 25 minutes", "in a minute". */
function untilText(seconds: number): string {
  if (seconds < 90) return 'in a minute';
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return `in about ${minutes} minutes`;
  const hours = Math.round(minutes / 60);
  if (hours < 36) return `in about ${hours} hours`;
  return `in about ${Math.round(hours / 24)} days`;
}

/** Seconds until the limit resets, from resets_in_seconds or resets_at (epoch seconds). */
function resetsIn(error: Record<string, unknown>, now: number): number | undefined {
  const inSeconds = error.resets_in_seconds;
  if (typeof inSeconds === 'number' && inSeconds >= 0) return inSeconds;
  const at = error.resets_at;
  if (typeof at === 'number' && at > 0) return Math.max(0, at - now / 1000);
  return undefined;
}

function usageLimit(error: Record<string, unknown>, now: number): ChatGptFailure {
  const seconds = resetsIn(error, now);
  const plan = typeof error.plan_type === 'string' ? ` (${error.plan_type})` : '';
  const when = seconds === undefined ? 'later' : untilText(seconds);
  return {
    code: 'usage-limit',
    message: `The ChatGPT plan's usage limit is reached${plan}. It resets ${when}; see Settings → Usage.`,
  };
}

/** What to tell the user about a refused request; undefined: the body says nothing this knows. */
export function chatgptFailure(status: number, body: unknown, now: number): ChatGptFailure | undefined {
  const error = objectOf(objectOf(body)?.error) ?? objectOf(body) ?? {};
  const type = typeof error.type === 'string' ? error.type : typeof error.code === 'string' ? error.code : '';
  if (type === 'usage_limit_reached' || (status === 429 && /usage_limit/.test(type))) return usageLimit(error, now);
  if (type === 'usage_not_included')
    return { code: 'not-included', message: "This ChatGPT plan doesn't include Codex, which Mose uses to reach it." };
  if (status === 401)
    return { code: 'signed-out', message: 'The ChatGPT sign-in has ended. Sign in again in Settings → Model.' };
  if (status === 429) return { code: 'rate-limited', message: 'ChatGPT is busy for this account. Try again shortly.' };
  if (status === 404 && /model/i.test(type))
    return { code: 'model', message: 'This ChatGPT account cannot use that model. Pick another in Settings → Model.' };
  return undefined;
}
