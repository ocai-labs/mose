// Real-Chromium reproduction of the Google Flights failures (2026-10-19): runs every case,
// prints one JSON line per case, and exits non-zero if any case does not behave as expected.
import { connectBrowser, SocketBrowserControl } from '../../src/browser/index.ts';

const control = new SocketBrowserControl();
const session = await connectBrowser({ control });
const origin = 'http://fixture-fake-internet:8081';
const call = async (name: string, args: Record<string, unknown>) => {
  const tool = session.tools().find(item => item.name === `browser.${name}`);
  if (!tool) throw new Error(`Unknown tool ${name}`);
  return (await tool.execute(args))[0] as Record<string, any>;
};
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const text = async (url: string) => String((await call('read_page', { url })).text);
type Element = { id: string; role: string; name: string };
const snapshot = async (url: string) =>
  (await call('snapshot', { url })) as { url: string; elements: Element[]; truncated: boolean };
const find = (elements: Element[], pattern: RegExp) => {
  const found = elements.find(element => pattern.test(element.name));
  if (!found) throw new Error(`no element ${pattern}`);
  return found;
};

const results: { case: string; pass: boolean; detail: string }[] = [];
async function check(name: string, run: () => Promise<string>) {
  try {
    results.push({ case: name, pass: true, detail: await run() });
  } catch (error) {
    results.push({
      case: name,
      pass: false,
      detail: (error as Error).message || `(empty ${(error as Error).constructor?.name})`,
    });
  }
  console.log(JSON.stringify(results.at(-1)));
}
const expect = (ok: boolean, detail: string) => {
  if (!ok) throw new Error(`unexpected: ${detail}`);
  return detail;
};

const spa = `${origin}/spa`;
await call('navigate', { url: spa });

await check('click a kept node while replaceState runs (same URL)', async () => {
  const { elements } = await snapshot(spa);
  await sleep(500); // several replaceState calls and price updates happen here
  await call('click', { url: spa, element: find(elements, /^Fare 2 /).id });
  return expect(/Picked price 2/.test(await text(spa)), await text(spa).then(t => t.slice(0, 60)));
});

await check('click a node rebuilt with the same name on a page over 300 elements', async () => {
  const shot = await snapshot(spa);
  await sleep(1_200); // at least one rebuild with new nodes
  await call('click', { url: spa, element: find(shot.elements, /^Nonstop 3$/).id });
  return expect(/Picked nonstop 3/.test(await text(spa)), `truncated=${shot.truncated}`);
});

await check('click a button whose centre is covered by a badge', async () => {
  const { elements } = await snapshot(spa);
  await call('click', { url: spa, element: find(elements, /^Badged fare$/).id });
  return expect(/Picked badged/.test(await text(spa)), 'clicked off-centre');
});

await check('click a pass-through row link through its own content (Google Flights result row)', async () => {
  const { elements } = await snapshot(spa);
  await call('click', { url: spa, element: find(elements, /^Pass-through row$/).id });
  return expect(/Picked row/.test(await text(spa)), 'clicked the content under it');
});

await check('never click a pass-through link through a dialog layer', async () => {
  const { elements } = await snapshot(spa);
  try {
    await call('click', { url: spa, element: find(elements, /^Row behind dialog$/).id });
  } catch (error) {
    return expect(
      /covered/.test((error as Error).message) && !/Clicked through/.test(await text(spa)),
      (error as Error).message,
    );
  }
  throw new Error(`clicked: ${(await text(spa)).slice(0, 60)}`);
});

let pushed = spa;
await check('pushState on click, then click with the snapshot URL', async () => {
  const { elements } = await snapshot(spa);
  await call('click', { url: spa, element: find(elements, /^Push URL$/).id });
  const after = await call('read_page', { url: spa }).catch(async () => (await call('tab_list', {})).tabs[0]);
  pushed = String(after.url);
  // The model still holds the pre-pushState URL and the snapshot ids.
  await call('click', { url: spa, element: find(elements, /^Fare 4 /).id });
  return expect(/Picked price 4/.test(await text(pushed)), `url now ${pushed}`);
});

await check('ids stay valid across a new snapshot', async () => {
  const first = await snapshot(pushed);
  const fare = find(first.elements, /^Fare 1 /);
  const second = await snapshot(pushed);
  const again = find(second.elements, /^Fare 1 /);
  await call('click', { url: pushed, element: fare.id });
  return expect(/Picked price 1/.test(await text(pushed)), `first ${fare.id}, second ${again.id}`);
});

await check('string coordinates ["x","y"]', async () => {
  await call('click', { url: pushed, coordinate: ['60', '40'] });
  return 'accepted';
});
await check('"x,y" coordinate string', async () => {
  await call('click', { url: pushed, coordinate: ['60,40'] });
  return 'accepted';
});
await check('string scroll deltas', async () => {
  await call('scroll', { url: pushed, coordinate: ['200', '200'], deltaX: '0', deltaY: '120' });
  await call('scroll', { url: pushed, deltaX: 0, deltaY: -120 });
  return 'accepted';
});
await check('invalid coordinate names the field', async () => {
  try {
    await call('click', { url: pushed, coordinate: ['left', 'top'] });
  } catch (error) {
    return expect(/coordinate/.test((error as Error).message), (error as Error).message || '(empty)');
  }
  throw new Error('accepted an invalid coordinate');
});
await check('key "ESC"', async () => {
  await call('key', { url: pushed, text: 'ESC' });
  return expect(/Escaped/.test(await text(pushed)), 'pressed');
});

await check('navigation to a document that replaces itself', async () => {
  const started = Date.now();
  const result = await call('navigate', { url: `${origin}/replace` });
  return expect(String(result.url).includes('/form'), `${result.url} in ${Date.now() - started} ms`);
});
await check('navigation through an HTTP redirect', async () => {
  const result = await call('navigate', { url: `${origin}/redirect` });
  return expect(String(result.url).includes('redirected=1'), String(result.url));
});

await session.close();
control.close();
const failed = results.filter(result => !result.pass);
console.log(failed.length ? `SPA_FAIL ${failed.length}/${results.length}` : `SPA_PASS ${results.length}`);
process.exit(failed.length ? 1 : 0);
