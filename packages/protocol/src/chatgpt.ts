// Settings → Model → ChatGPT: signing in with a ChatGPT plan (packages/chatgpt), so the `chatgpt` provider preset can
// run turns on it. The page starts a sign-in and opens its `url` (OpenAI's sign-in page) in a new tab; the browser
// comes back to the host on this computer by itself, or the user pastes the address it ended on (opened from another
// device, or the callback port is taken), or signs in with a code instead (device). No message carries a token: only
// the account's email and plan.
import { z } from 'zod';
import { kindsOf, opt, str, tagged } from './shape.ts';

const requestId = str;

/** Why the last sign-in did not finish; the page words each one (a newer host may send others: shown as failed). */
export const ChatGptErrorCodeSchema = z.enum([
  'denied',
  'state-mismatch',
  'no-code',
  'exchange-failed',
  'no-account',
  'expired',
  'network',
  'timeout',
  'device-unavailable',
]);
export type ChatGptErrorCode = z.infer<typeof ChatGptErrorCodeSchema>;

export const ChatGptStateSchema = z.object({
  /** Absent when signed out. planType: plus, pro, business… as OpenAI names it. */
  account: opt(z.object({ email: opt(str), planType: opt(str) })),
  /** A sign-in under way: the page to open, and whether the browser can come back to the host by itself (false: the
   * address has to be pasted). A device sign-in also carries the code the user enters (userCode) on OpenAI's page
   * (verifyUrl, also its url); it has nothing to paste and finishes when the host's poll sees the code entered. */
  signIn: opt(z.object({ url: str, listening: z.boolean(), userCode: opt(str), verifyUrl: opt(str) })),
  /** The last sign-in's failure (a ChatGptErrorCode as a string), until the next one starts. */
  error: opt(str),
});
export type ChatGptState = z.infer<typeof ChatGptStateSchema>;

export const chatgptClientMessages = [
  /** Each answers chatgpt.state. */
  tagged('chatgpt.get', { requestId }),
  /** Starts a sign-in (one that was under way ends): in the browser (the default), or with a code entered on OpenAI's
   * page (`device`, for a host the browser cannot come back to; device-code sign-in is turned on in ChatGPT first). */
  tagged('chatgpt.signIn', { requestId, method: opt(z.enum(['browser', 'device'])) }),
  /** The address the browser ended on after signing in (http://localhost:1455/auth/callback?code=…&state=…), or its
   * query. A wrong one is refused as `input` and the sign-in goes on. */
  tagged('chatgpt.paste', { requestId, url: str.min(1).max(4096) }),
  tagged('chatgpt.cancel', { requestId }),
  /** Forgets the tokens; a `chatgpt` provider blocks Send until the next sign-in. */
  tagged('chatgpt.signOut', { requestId }),
] as const;

export const chatgptServerMessages = [
  /** The answer to chatgpt.*; also sent to every page whenever it changes (then without requestId). */
  ChatGptStateSchema.extend({ t: z.literal('chatgpt.state'), requestId: opt(str) }),
] as const;

export const CHATGPT_KINDS = kindsOf(chatgptClientMessages);
