// Turns a takeover the agent asked for into a page sample (test/pages/fixtures), from what the detector recorded:
// the rule, the phrase or path it matched, and the elements it checked. Nothing from the page beyond that.
//
//   node scripts/sample-from-takeover.ts <takeovers.json> --name <file> --expect <captcha|blocked|login_required|none>
//        [--index <n>] [--todo "<why it is wrong today>"]
//
// --expect is what the page really asked for, as the person who saw it says: for a wrong ask, "none". --index picks
// a takeover (0 is the oldest; default the latest with evidence). --todo marks a verdict the detector still gets
// wrong, so the sample is expected to fail until the fix lands. The log is <state dir>/takeovers.json, ~/.mose by
// default, which the Docker deployment mounts as /data.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { type SampleExpectation, sampleHtml } from '../src/browser/sample.ts';
import type { DetectionEvidence } from '../src/contracts.ts';

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    name: { type: 'string' },
    expect: { type: 'string' },
    index: { type: 'string' },
    todo: { type: 'string' },
  },
});
const [file] = positionals;
const expected = values.expect === 'none' ? null : values.expect;
if (
  !file ||
  !values.name ||
  !/^[a-z0-9-]{1,80}$/.test(values.name) ||
  (expected !== null && !['captcha', 'blocked', 'login_required'].includes(expected ?? ''))
) {
  console.error(
    'Usage: node scripts/sample-from-takeover.ts <takeovers.json> --name <kebab-name> --expect <captcha|blocked|login_required|none> [--index <n>] [--todo "<why>"]',
  );
  process.exit(2);
}

type Takeover = { tookOverAt: string; url: string; reason?: string; evidence?: DetectionEvidence };
const takeovers: Takeover[] = JSON.parse(readFileSync(file, 'utf8')).takeovers ?? [];
const index =
  values.index !== undefined ? Number(values.index) : takeovers.findLastIndex(takeover => takeover.evidence);
const takeover = takeovers[index];
if (!takeover?.evidence) {
  console.error(
    takeover ? `Takeover ${index} has no evidence (recorded before evidence was kept)` : 'No takeover with evidence',
  );
  process.exit(1);
}
let host: string | undefined;
try {
  host = new URL(takeover.url).hostname;
} catch {
  /* no page address */
}
const expect: SampleExpectation = {
  needsUser: expected as SampleExpectation['needsUser'],
  // A page that asked for nothing showed no check either.
  ...(expected === null ? { challenge: false } : {}),
  ...(values.todo ? { todo: values.todo } : {}),
};
const target = new URL(`../test/pages/fixtures/${values.name}.html`, import.meta.url);
if (existsSync(target)) {
  console.error(`${values.name}.html exists already; pick another --name`);
  process.exit(1);
}
writeFileSync(
  target,
  sampleHtml({
    evidence: takeover.evidence,
    ...(host ? { host } : {}),
    expect,
    // Only the site and the day: the full address may carry an order, a search or an account.
    note: `From a takeover on ${host ?? 'an unknown site'}, ${takeover.tookOverAt.slice(0, 10)}: the detector said ${takeover.evidence.rule}${takeover.evidence.match ? ` "${takeover.evidence.match}"` : ''}; a person said ${values.expect}.`,
  }),
);
console.log(`Wrote test/pages/fixtures/${values.name}.html; run pnpm --filter @mose/browser-tools test:pages`);
