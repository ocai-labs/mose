// What each browser tool does once the session has picked the tab and checked the page: one function per tool.
// An action returns its own result, or nothing: then the result is read from the page after it.
import type { JSHandle, Page } from 'playwright-core';
import { NeedsUser } from '../contracts.ts';
import { connected, ended } from './call-scope.ts';
import { BrowserControlError } from './control.ts';
import { errorPageError } from './detection.ts';
import type { Elements } from './element-registry.ts';
import { BrowserElementError, BrowserToolError } from './elements.ts';
import { normalizeKey } from './keys.ts';
import { signIn } from './login.ts';
import type { Tabs } from './tabs.ts';
import { LIMIT, type Name, url } from './tool-schemas.ts';

interface Call {
  tabs: Tabs;
  elements: Elements;
  page: Page;
  args: Record<string, unknown>;
  /** The tab's document before the action, when it changes the page. */
  before: JSHandle<Document> | undefined;
}
type Action = (call: Call) => Promise<unknown[] | undefined>;

/** Input actions: the result says whether the page navigated. */
const INPUT: ReadonlySet<Name> = new Set(['click', 'type', 'key', 'scroll']);

export async function act(
  tabs: Tabs,
  elements: Elements,
  name: Name,
  args: Record<string, unknown>,
  page: Page,
  before: JSHandle<Document> | undefined,
): Promise<unknown[]> {
  connected();
  const source = page.url();
  const result = await ACTIONS[name]({ tabs, elements, page, args, before });
  if (result) return result;
  return INPUT.has(name) ? tabs.afterInput(page, source, before) : tabs.settled(page);
}

/** Through the console, the tab's own main-frame commit is waited for after the console's navigation. */
function mainFrameNavigation(tabs: Tabs, page: Page): Promise<unknown> | undefined {
  const navigated = tabs.control.action
    ? page.waitForEvent('framenavigated', { predicate: frame => frame === page.mainFrame(), timeout: 15_000 })
    : undefined;
  // Attach immediately: a console failure must not orphan the event timeout.
  void navigated?.catch(() => {});
  return navigated;
}

async function committed(tabs: Tabs, page: Page, navigated: Promise<unknown> | undefined): Promise<undefined> {
  if (navigated) {
    await ended(navigated);
    await tabs.loaded(page, 15_000);
  }
  return undefined;
}

const navigate: Action = async ({ tabs, page, args, before }) => {
  const navigated = mainFrameNavigation(tabs, page);
  const previous = tabs.navigations.get(page);
  try {
    await tabs.input(page, { kind: 'navigate', url: String(args.url) }, () =>
      page.goto(String(args.url), { waitUntil: 'domcontentloaded', timeout: 15_000 }),
    );
  } catch (error) {
    // Say why from the recorded request (HTTP status or net::ERR code), not with a bare failure.
    const attempt = tabs.navigations.get(page);
    if (!(error instanceof NeedsUser) && attempt !== previous && (attempt?.error || (attempt?.status ?? 0) >= 400))
      throw errorPageError(attempt);
    // The console's wait can miss a document that replaced the requested one (a script or meta
    // redirect commits a second loader). A tab that did load a new HTTP(S) document is a success.
    const timedOut =
      (error instanceof BrowserControlError && error.message === 'Browser console: navigation timed out') ||
      (error instanceof Error && error.name === 'TimeoutError');
    if (!timedOut) throw error;
    if (
      !(
        (await tabs.loaded(page, 2_000)) &&
        url.safeParse(page.url()).success &&
        (!before || !(await tabs.isCurrent(before)))
      )
    ) {
      throw new BrowserToolError(
        `Navigation to ${new URL(String(args.url)).hostname} is still loading after 15 s; call browser_wait, then browser_tab_list or browser_read_page to see where the tab is`,
      );
    }
    return tabs.settled(page);
  }
  return committed(tabs, page, navigated);
};

const back: Action = async ({ tabs, page }) => {
  const navigated = mainFrameNavigation(tabs, page);
  await tabs.input(page, { kind: 'back' }, () => page.goBack({ waitUntil: 'domcontentloaded', timeout: 15_000 }));
  return committed(tabs, page, navigated);
};

const readPage: Action = async ({ tabs, page, args }) => {
  const evidence = await tabs.evidence(page);
  const max = (args.maxChars as number | undefined) ?? LIMIT;
  return tabs.output(
    args.view === 'cursor'
      ? { coordinate: tabs.cursor, url: page.url() }
      : {
          url: page.url(),
          title: evidence.title,
          text: evidence.text.slice(0, max),
          truncated: evidence.text.length >= max,
        },
  );
};

const screenshot: Action = async ({ tabs, page, args }) => {
  const region = args.region as [number, number, number, number] | undefined;
  if (region && (region[2] <= region[0] || region[3] <= region[1]))
    throw new BrowserToolError('Invalid screenshot region');
  const png = await page.screenshot({
    type: 'png',
    fullPage: false,
    scale: 'css',
    timeout: 10_000,
    ...(region
      ? { clip: { x: region[0], y: region[1], width: region[2] - region[0], height: region[3] - region[1] } }
      : {}),
  });
  if (png.length > 4 * 1024 * 1024) throw new BrowserToolError('Screenshot exceeds size limit');
  return tabs.output({ type: 'image', mediaType: 'image/png', base64: png.toString('base64'), url: page.url() });
};

const click: Action = async ({ tabs, elements, page, args }) => {
  const mode = args.action ?? 'click';
  if (args.element && (args.coordinate || args.start || mode !== 'click'))
    throw new BrowserToolError('Element click requires click action without coordinates');
  if (args.element) await elements.aim(page, String(args.element));
  const coordinate = args.coordinate as [number, number] | undefined;
  if (mode === 'drag') {
    if (!args.start || !coordinate) throw new BrowserToolError('Drag requires start and end coordinates');
    await tabs.move(page, args.start as [number, number]);
    await tabs.mouse(page, 'mousePressed', 'left');
    try {
      await tabs.move(page, coordinate);
    } finally {
      await tabs.mouse(page, 'mouseReleased', 'left');
    }
    return undefined;
  }
  if (coordinate) await tabs.move(page, coordinate);
  const button = (args.button as 'left' | 'middle' | 'right' | undefined) ?? 'left';
  if (mode === 'down') await tabs.mouse(page, 'mousePressed', button);
  else if (mode === 'up') await tabs.mouse(page, 'mouseReleased', button);
  else if (mode === 'click') {
    connected();
    if (!tabs.control.action)
      await page.mouse.click(...tabs.cursor, { button, clickCount: (args.count as number | undefined) ?? 1 });
    else
      for (let count = 1; count <= Number(args.count ?? 1); count++) {
        await tabs.mouse(page, 'mousePressed', button, count);
        await tabs.mouse(page, 'mouseReleased', button, count);
      }
  }
  return undefined;
};

const type: Action = async ({ tabs, elements, page, args, before }) => {
  if (args.element) {
    // Never type into another document if the focus click navigated.
    await elements.focus(page, String(args.element));
    await tabs.evidence(page);
    if (!before || !(await tabs.isCurrent(before))) throw new BrowserElementError('navigated', String(args.element));
  }
  await tabs.input(page, { kind: 'text', text: String(args.text) }, () => page.keyboard.insertText(String(args.text)));
  return undefined;
};

const key: Action = async ({ tabs, page, args }) => {
  const combination = normalizeKey(String(args.text));
  if (tabs.control.action) {
    const keys = combination.split('+');
    for (const key of keys) await tabs.input(page, { kind: 'key', type: 'keyDown', key }, async () => {});
    if (args.duration) await page.waitForTimeout(Number(args.duration) * 1000);
    for (const key of keys.reverse()) await tabs.input(page, { kind: 'key', type: 'keyUp', key }, async () => {});
  } else if (args.duration) {
    const held: string[] = [];
    try {
      for (const part of combination.split('+')) {
        await page.keyboard.down(part);
        held.push(part);
      }
      await page.waitForTimeout(Number(args.duration) * 1000);
    } finally {
      for (const part of held.reverse()) await page.keyboard.up(part);
    }
  } else await page.keyboard.press(combination);
  return undefined;
};

const scroll: Action = async ({ tabs, page, args }) => {
  if (args.coordinate) await tabs.move(page, args.coordinate as [number, number]);
  const deltaX = Number(args.deltaX);
  const deltaY = Number(args.deltaY);
  await tabs.input(page, { kind: 'wheel', x: tabs.cursor[0], y: tabs.cursor[1], deltaX, deltaY }, () =>
    page.mouse.wheel(deltaX, deltaY),
  );
  return undefined;
};

const ACTIONS: Record<Name, Action> = {
  navigate,
  back,
  tab_switch: async ({ tabs, page }) => {
    await tabs.input(page, { kind: 'tab_switch', url: page.url() }, () => page.bringToFront());
    return undefined;
  },
  // tab_list is answered by the session before an action runs.
  tab_list: async () => undefined,
  read_page: readPage,
  snapshot: ({ elements, page }) => elements.snapshot(page),
  screenshot,
  click,
  type,
  key,
  scroll,
  wait: async ({ page, args }) => {
    await ended(page.waitForTimeout(Number(args.duration) * 1000));
    return undefined;
  },
  login: ({ tabs, page, args, before }) => signIn(tabs, page, args, before),
};
