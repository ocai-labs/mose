export const POLICY_DIR: string;
export const POLICY_FILE: string;
export const MAX_POLICY_URL: number;
/** The policy as the file holds it (pretty JSON and a newline), or an Error naming what is not allowed. */
export function checkPolicy(value: unknown): string | Error;
/** Writes `text` into `dir`/user.json unless it already holds it. */
export function writePolicy(dir: string, text: string): 'changed' | 'unchanged';
