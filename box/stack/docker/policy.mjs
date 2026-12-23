// The browser's second managed Chromium policy: the user's search engine and home page (Settings → Browser). The host
// runs `docker compose exec -T files node /app/policy.mjs` with the policy as JSON on stdin; this writes it to
// /policy/user.json (the browser-policy volume, which the browser mounts read-only and links into
// /etc/chromium/policies/managed) by a rename, so Chromium never reads half a file, and answers `changed` or
// `unchanged`. Only these policies are taken, each checked, so even a host that went wrong cannot set any other
// Chromium policy (extensions, proxies, downloads) through this file. Chromium reads the file when it starts.
import fs from 'node:fs';

export const POLICY_DIR = '/policy';
export const POLICY_FILE = 'user.json';
export const MAX_POLICY_URL = 2048;
const MAX_INPUT = 16 * 1024;

const isUrl = (value, searchTerms) => {
  if (typeof value !== 'string' || !value || value.length > MAX_POLICY_URL) return false;
  if (searchTerms && !value.includes('{searchTerms}')) return false;
  try {
    const url = new URL(value.replaceAll('{searchTerms}', 'x'));
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
};

/** Each policy this file may set, and what its value must be. */
const ALLOWED = {
  DefaultSearchProviderEnabled: value => value === true,
  DefaultSearchProviderName: value => typeof value === 'string' && value.length > 0 && value.length <= 128,
  DefaultSearchProviderSearchURL: value => isUrl(value, true),
  DefaultSearchProviderSuggestURL: value => isUrl(value, true),
  HomepageIsNewTabPage: value => typeof value === 'boolean',
  HomepageLocation: value => isUrl(value, false),
  NewTabPageLocation: value => isUrl(value, false),
};

/** The policy as the file holds it, or an Error naming what is not allowed. */
export function checkPolicy(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return new Error('not an object');
  for (const [key, entry] of Object.entries(value)) {
    const check = ALLOWED[key];
    if (!check) return new Error(`policy not allowed: ${key.slice(0, 64)}`);
    if (!check(entry)) return new Error(`bad value for ${key}`);
  }
  if (value.DefaultSearchProviderEnabled === true && !value.DefaultSearchProviderSearchURL)
    return new Error('a search provider needs its address');
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** Writes `text` into `dir`/user.json unless it already holds it: 'changed' or 'unchanged'. */
export function writePolicy(dir, text) {
  const file = `${dir}/${POLICY_FILE}`;
  let current;
  try {
    current = fs.readFileSync(file, 'utf8');
  } catch {
    current = undefined;
  }
  if (current === text) return 'unchanged';
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, text, { mode: 0o644 });
  fs.renameSync(temporary, file);
  return 'changed';
}

if (process.argv[1]?.endsWith('/policy.mjs')) {
  const chunks = [];
  let size = 0;
  process.stdin.on('data', chunk => {
    size += chunk.length;
    if (size > MAX_INPUT) {
      console.error('policy too large');
      process.exit(2);
    }
    chunks.push(chunk);
  });
  process.stdin.on('end', () => {
    let parsed;
    try {
      parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      console.error('not JSON');
      process.exit(2);
    }
    const text = checkPolicy(parsed);
    if (text instanceof Error) {
      console.error(text.message);
      process.exit(2);
    }
    try {
      console.log(writePolicy(POLICY_DIR, text));
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    }
  });
}
