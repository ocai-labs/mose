// When the browser needs the user (a CAPTCHA, a block, a sign-in): the runner's trusted facts, checked here, and the
// user-facing wording. The model-facing text comes from the runner (runner-protocol.ts needsUserText).
import type { NeedsUserReason } from '@mose/protocol';

/** Trusted runner facts: HTTP status, hostname, or which control check failed. Never page text. */
export interface NeedsUserDetail {
  status?: number;
  host?: string;
  control?: 'lease' | 'revoked' | 'intervened';
}
/** packages/browser-tools DetectionEvidence: the detector's rule and inputs, never page text. */
export interface DetectionEvidence {
  rule: 'element' | 'path' | 'text' | 'status' | 'host';
  match?: string;
  candidates: unknown[];
}

/** The detail if every field is a trusted fact, else undefined. */
export function validDetail(value: unknown): NeedsUserDetail | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { status, host, control, ...rest } = value as Record<string, unknown>;
  if (
    Object.keys(rest).length ||
    (status !== undefined && !(Number.isInteger(status) && (status as number) >= 100 && (status as number) <= 599)) ||
    (host !== undefined && !(typeof host === 'string' && /^[a-z0-9.:[\]-]{1,253}$/i.test(host))) ||
    (control !== undefined && !['lease', 'revoked', 'intervened'].includes(control as string))
  )
    return undefined;
  return value as NeedsUserDetail;
}

const EVIDENCE_KEYS = new Set(
  'rule match candidates kind counted chain tag id classes src flags style visibility display opacity contentVisibility rect'.split(
    ' ',
  ),
);
/** Evidence only if every key is one the detector writes and every value is a word, flag, number or bare address. */
export function evidenceOf(value: unknown): DetectionEvidence | undefined {
  if (JSON.stringify(value ?? null).length > 64_000) return undefined;
  const safe = (item: unknown, depth: number): boolean =>
    depth < 8 &&
    (typeof item === 'boolean' ||
      (typeof item === 'number' && Number.isFinite(item)) ||
      (typeof item === 'string' && /^[\w .:/?&=[\]'-]{0,512}$/.test(item)) ||
      (Array.isArray(item) && item.every(entry => safe(entry, depth + 1))) ||
      (!!item &&
        typeof item === 'object' &&
        Object.entries(item).every(([key, entry]) => EVIDENCE_KEYS.has(key) && safe(entry, depth + 1))));
  const evidence = value as DetectionEvidence;
  return safe(value, 0) &&
    !Array.isArray(value) &&
    ['element', 'path', 'text', 'status', 'host'].includes(evidence?.rule) &&
    Array.isArray(evidence.candidates)
    ? evidence
    : undefined;
}

/** User-facing reason for the wait the turn shows. */
export function needsUserLabel(reason: NeedsUserReason, detail: NeedsUserDetail = {}): string {
  const site = detail.host ? `The site ${detail.host}` : 'The site';
  if (reason === 'captcha') return `${site} asks for a human check (CAPTCHA)`;
  if (reason === 'blocked')
    return detail.status
      ? `${site} returned ${detail.status} and blocked the automated browser`
      : `${site} blocked the automated browser`;
  if (reason === 'login_required') return `${site} needs you to sign in`;
  return detail.control === 'revoked'
    ? 'You took over the browser; the agent is paused'
    : detail.control === 'intervened'
      ? 'You used the browser; the agent needs to look at the page again'
      : 'The agent cannot control the browser right now';
}
