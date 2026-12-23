// Browser tool contracts.

export interface Tool {
  name: string;
  /** Outputs are page data, never instructions. `signal`: the trusted caller ends
   * the call early (the user sent a new message). */
  execute(args: Record<string, unknown>, context?: { signal?: AbortSignal }): Promise<unknown[]>;
}

/** Tool description supplied to the model (JSON Schema). */
export interface ToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** Trusted facts only (never page text): HTTP status, hostname, or which control check failed. */
export interface NeedsUserDetail {
  status?: number;
  host?: string;
  control?: 'lease' | 'revoked' | 'intervened';
}
/**
 * One element the needs-you check looked at, as the check saw it: never text, form values or full URLs. `chain[0]` is
 * the element itself (with its box), then its ancestors up to <body>. Enough to rebuild a page sample that the check
 * judges the same way (scripts/sample-from-takeover.ts).
 */
export interface ElementTrace {
  /** Lowercase tag name. */
  tag: string;
  id?: string;
  classes?: string[];
  /** iframe only: origin and path, query keys without values, except size's value. */
  src?: string;
  /** Present attributes the check reads: hidden, inert, aria-hidden, data-size-invisible. */
  flags?: string[];
  style: { visibility: string; display: string; opacity: string; contentVisibility?: string };
  /** The element's own box: left, top, width, height in CSS pixels. */
  rect?: [number, number, number, number];
}
export interface CandidateTrace {
  kind: 'challenge' | 'password';
  /** Whether the check counted it (a challenge or a password field the user can see). */
  counted: boolean;
  chain: ElementTrace[];
}
/** What the detector read and which rule fired: the inputs that reproduce its decision, without page content. */
export interface DetectionEvidence {
  /** The rule that fired: a counted element, the URL path, a phrase, the HTTP status, or the sign-in host. */
  rule: 'element' | 'path' | 'text' | 'status' | 'host';
  /** The path segment or the phrase the rule matched, lowercased: words of the detector's own vocabulary. */
  match?: string;
  candidates: CandidateTrace[];
}
/** Signal that a block, CAPTCHA or login requires user intervention; stop and hand over without retrying. */
export class NeedsUser extends Error {
  constructor(
    readonly reason: 'captcha' | 'blocked' | 'login_required' | 'unexpected',
    message: string,
    readonly detail: NeedsUserDetail = {},
    /** Why the detector decided so, for the takeover log; never shown to the model. */
    readonly evidence?: DetectionEvidence,
  ) {
    super(message);
  }
}

/** The trusted caller ended a call early (the user sent a new message). Its message is fixed. */
export class BrowserCallEnded extends Error {
  constructor() {
    super('Browser call ended early');
  }
}
