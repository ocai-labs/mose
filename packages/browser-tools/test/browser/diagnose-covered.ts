// Test-only diagnostic (2026-10-19): what covers Google Flights elements whose every hit-test probe misses.
// Drives a local Chrome read-only (no input), prints tags/roles/relations only, never page text.
// node test/browser/diagnose-covered.ts [url]
import { chromium } from 'playwright-core';
import { coverDiagnosticHelper, pageElementsHelper } from '../../src/browser/elements.ts';

const url =
  process.argv[2] ??
  'https://www.google.com/travel/flights?hl=en&q=Flights%20from%20SFO%20to%20LAX%20on%202026-10-27%20through%202026-10-27';
const browser = await chromium.launch({
  executablePath: process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  headless: true,
});
const page = await browser.newPage({ viewport: { width: 1280, height: 711 }, locale: 'en-US' });
await page.goto(url, { waitUntil: 'load' });
await page.waitForTimeout(4000);
const scan = (label: string) =>
  page
    .evaluate(
      ([elements, cover]) => {
        const pageElements = new Function(`return (${elements})`)();
        const diagnose = new Function(`return (${cover})`)();
        const { elements: records, nodes } = pageElements({ nodes: true });
        return records.flatMap((record: any, i: number) => {
          const { x, y, width, height } = record.rect;
          const cx = x + width / 2;
          const cy = y + height / 2;
          if (record.hit || cx < 0 || cy < 0 || cx >= innerWidth || cy >= innerHeight) return [];
          return [{ role: record.role, size: `${Math.round(width)}x${Math.round(height)}`, ...diagnose(nodes[i]) }];
        });
      },
      [pageElementsHelper.toString(), coverDiagnosticHelper.toString()] as const,
    )
    .then(found => {
      console.log(`## ${label}: ${found.length} covered`);
      for (const item of found) console.log(JSON.stringify(item));
    });
await scan('results');
for (let i = 0; i < 4; i++) {
  await page.mouse.wheel(0, 500);
  await page.waitForTimeout(800);
  await scan(`scrolled ${i + 1}`);
}
// Pick the first visible departing row (a pass-through link: click its centre) and scan the returning flights and booking pages.
for (const stage of ['returning flights', 'booking options']) {
  const row = await page.evaluate(
    () =>
      [...document.querySelectorAll('[role=link]')]
        .map(n => n.getBoundingClientRect())
        .filter(r => r.width > 600 && r.y > 0 && r.y + r.height < innerHeight)
        .map(r => [r.x + r.width / 2, r.y + r.height / 2])[0],
  );
  if (!row) break;
  await page.mouse.click(row[0]!, row[1]!);
  await page.waitForTimeout(4000);
  await scan(stage);
  for (let i = 0; i < 2; i++) {
    await page.mouse.wheel(0, 500);
    await page.waitForTimeout(800);
    await scan(`${stage} scrolled ${i + 1}`);
  }
  await page.mouse.wheel(0, -2000);
  await page.waitForTimeout(800);
}
await browser.close();
