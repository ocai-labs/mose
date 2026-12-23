// Page samples: real-world page shapes the needs-you detection got wrong (or must keep getting right), rendered in a
// real Chrome so visibility comes from layout, not from mocks. Each fixtures/*.html names its expectation in
// <meta name="expect"> (a "todo" there marks a known wrong verdict, expected to fail until fixed), and optionally the
// URL it is served at (<meta name="url">) and its HTTP status (<meta name="status">). Add a sample for every page that
// ever asked the user for nothing, or missed a real check: scripts/sample-from-takeover.ts writes one from a takeover.
// Needs a local Chrome or Chromium: CHROME_PATH, or the usual install locations.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { type Browser, chromium, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { detectNeedsUser, type PageEvidence } from '../../src/browser/detection.ts';
import { pageEvidenceHelper } from '../../src/browser/page-helpers.ts';
import { type SampleExpectation, sampleHtml } from '../../src/browser/sample.ts';

const chrome = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
].find(path => path && existsSync(path));
if (!chrome) throw new Error('No Chrome found: set CHROME_PATH to run the page samples');

interface Sample {
  name: string;
  html: string;
  url: string;
  status?: number;
  expect: SampleExpectation;
}
function sample(name: string, html: string): Sample {
  const meta = (key: string) =>
    new RegExp(`<meta name="${key}" content='([^']*)'>|<meta name="${key}" content="([^"]*)">`).exec(html);
  const expectation = meta('expect');
  if (!expectation) throw new Error(`${name} has no <meta name="expect">`);
  const status = meta('status');
  return {
    name,
    html,
    url: meta('url')?.[2] ?? 'https://fixture.test/',
    ...(status ? { status: Number(status[2]) } : {}),
    expect: JSON.parse(expectation[1] ?? expectation[2]!) as SampleExpectation,
  };
}
const fixtures = new URL('fixtures/', import.meta.url);
const samples = readdirSync(fixtures)
  .filter(name => name.endsWith('.html'))
  .map(name => sample(name, readFileSync(new URL(name, fixtures), 'utf8')));

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch({ executablePath: chrome, headless: true });
});
afterAll(async () => {
  await browser?.close();
});

/** Loads the sample offline at its URL (every other request, such as a third-party frame, gets an empty document)
 * and reads it the way the browser tools do. */
async function judge(sample: Sample, run: (page: Page, evidence: PageEvidence) => Promise<void>) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 772 } });
  try {
    await page.route('**/*', route =>
      route.request().url() === sample.url
        ? route.fulfill({ status: sample.status ?? 200, contentType: 'text/html', body: sample.html })
        : route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>frame</title>' }),
    );
    await page.goto(sample.url);
    const evidence = await page.evaluate(pageEvidenceHelper);
    await run(page, { ...evidence, url: page.url(), ...(sample.status ? { status: sample.status } : {}) });
  } finally {
    await page.close();
  }
}

describe('needs-you detection on page samples', () => {
  it.each(
    samples.map(item => [`${item.name}${item.expect.todo ? ` (todo: ${item.expect.todo})` : ''}`, item] as const),
  )('%s', async (_name, item) => {
    await judge(item, async (_page, evidence) => {
      const verdict = {
        needsUser: detectNeedsUser(evidence)?.reason ?? null,
        ...(item.expect.challenge !== undefined ? { challenge: evidence.challenge } : {}),
        ...(item.expect.password !== undefined ? { password: evidence.password } : {}),
      };
      const { todo, ...expected } = item.expect;
      // A known wrong verdict must still be wrong: when it is right, the fix landed and the todo goes.
      if (todo) expect(verdict, `${item.name} is judged right now: remove its todo`).not.toEqual(expected);
      else expect(verdict).toEqual(expected);
    });
  });
});

describe('a sample rebuilt from what the detector recorded gets the same verdict', () => {
  it.each(samples.map(item => [item.name, item] as const))('%s', async (_name, item) => {
    await judge(item, async (_page, evidence) => {
      const verdict = detectNeedsUser(evidence);
      const rebuilt = sample(
        'rebuilt',
        sampleHtml({
          evidence: verdict?.evidence ?? { candidates: evidence.candidates ?? [] },
          host: new URL(evidence.url).hostname,
          ...(evidence.status ? { status: evidence.status } : {}),
          expect: { needsUser: (verdict?.reason as SampleExpectation['needsUser']) ?? null },
          note: `rebuilt from ${item.name}`,
        }),
      );
      await judge(rebuilt, async (_page, again) => {
        expect(detectNeedsUser(again)?.reason).toBe(verdict?.reason);
        expect(detectNeedsUser(again)?.evidence?.rule).toBe(verdict?.evidence?.rule);
        expect(again.challenge).toBe(evidence.challenge);
        expect(again.password).toBe(evidence.password);
      });
    });
  });
});
