// Secrets never leave the host in tool output (to the model) or in step cards (to pages). Three layers: values the
// host knows are secret (its own keys), values that change while it runs (saved passwords, credentials/vault.ts), and
// shapes that look like credentials.

export const HIDDEN = '[hidden]';

const PATTERNS: RegExp[] = [
  /\bBearer\s+[^\s"\\]+/gi,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
  /\b(?:password|passwd|secret|token|api[_-]?key|cookie|authorization)\s*[:=]\s*[^\s,;}"]+/gi,
];

/**
 * The ways a secret can reach tool output besides as typed: percent-encoded in a URL (either hex case), form-encoded
 * (spaces as +), escaped inside a JSON string, or HTML-escaped in page text. Each differs from the secret only when
 * it has characters those encodings change.
 */
export function secretForms(secret: string): string[] {
  const percent = encodeURIComponent(secret);
  const html = secret.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const forms = [
    secret,
    percent,
    percent.replace(/%[0-9A-F]{2}/g, hex => hex.toLowerCase()),
    encodeURI(secret),
    new URLSearchParams({ s: secret }).toString().slice(2),
    percent.replace(/%20/g, '+'),
    JSON.stringify(secret).slice(1, -1),
    html,
    html.replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
    html.replace(/"/g, '&quot;').replace(/'/g, '&#x27;'),
  ];
  return [...new Set(forms)];
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Text with a secret hidden in each of its forms. wholeToken: only where a form stands alone, not inside a longer
 * word or number (neither side touches a letter or digit).
 */
export function hideSecret(text: string, secret: string, { wholeToken = false } = {}): string {
  let out = text;
  for (const form of secretForms(secret)) {
    if (!out.includes(form)) continue;
    out = wholeToken
      ? out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(form)}(?![\\p{L}\\p{N}])`, 'gu'), HIDDEN)
      : out.split(form).join(HIDDEN);
  }
  return out;
}

export class Redactor {
  readonly #secrets: string[];
  readonly #also: ((text: string) => string) | undefined;
  /** `also`: hides the secrets that change while the host runs (the vault's saved passwords). */
  constructor(secrets: (string | undefined)[] = [], also?: (text: string) => string) {
    // Short values would hide ordinary words.
    this.#secrets = secrets.filter((value): value is string => typeof value === 'string' && value.length >= 8);
    this.#also = also;
  }

  /** A secret learned later (a provider key saved in Settings). */
  add(secret: string | undefined) {
    if (typeof secret === 'string' && secret.length >= 8 && !this.#secrets.includes(secret)) this.#secrets.push(secret);
  }

  text(value: string): string {
    let out = this.#also ? this.#also(value) : value;
    for (const secret of this.#secrets) out = out.split(secret).join(HIDDEN);
    for (const pattern of PATTERNS) out = out.replace(pattern, HIDDEN);
    return out;
  }

  /** Every string inside a JSON-like value. */
  deep<T>(value: T): T {
    if (typeof value === 'string') return this.text(value) as T;
    if (Array.isArray(value)) return value.map(item => this.deep(item)) as T;
    if (value && typeof value === 'object')
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, this.deep(item)])) as T;
    return value;
  }
}
