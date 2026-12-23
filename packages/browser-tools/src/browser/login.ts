// browser.login: fill the page's sign-in form with the sign-in the host resolved and submit it. A username-only
// first step is followed to the password step. Text goes in through the console like browser_type; nothing typed
// is read back or returned, and nothing is typed outside `site` or over plain http (but on localhost). No form at all, or handoff: the user signs in on
// the desktop (a takeover).
import type { ElementHandle, JSHandle, Page } from 'playwright-core';
import { BrowserCallEnded, NeedsUser } from '../contracts.ts';
import { connected, documentGone, ended, release } from './call-scope.ts';
import { hostOf } from './detection.ts';
import { BrowserToolError } from './elements.ts';
import { focusFieldHelper, loginFieldsHelper } from './page-helpers.ts';
import type { Tabs } from './tabs.ts';

type Field = ElementHandle<HTMLInputElement> | null;
const loginFieldsInPage = loginFieldsHelper as () => [HTMLInputElement | null, HTMLInputElement | null];
/** The tab is on the sign-in's site (its registrable domain or a subdomain of it). */
const onSite = (source: string, site: string) => {
  const host = hostOf(source)?.toLowerCase();
  return !!host && (host === site || host.endsWith(`.${site}`));
};
/** Over https, or plain http only on this machine: anyone on the network reads what is typed over plain http. */
const secure = (source: string) => {
  try {
    const { protocol, hostname } = new URL(source);
    return protocol === 'https:' || (protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(hostname));
  } catch {
    return false;
  }
};

/** Before anything is typed: the tab is on the sign-in's site, over https (or plain http on this machine). */
function checkTab(source: string, site: string) {
  if (!onSite(source, site))
    throw new BrowserToolError(
      `The tab left ${site} during sign-in, so nothing more was typed; take a screenshot to see where it is`,
    );
  if (!secure(source))
    throw new BrowserToolError(
      'The page is plain http, so the password was not typed; use the https address, or browser_login with handoff so the user signs in themselves',
    );
}

export async function signIn(
  tabs: Tabs,
  page: Page,
  args: Record<string, unknown>,
  before: JSHandle<Document> | undefined,
): Promise<unknown[]> {
  const detail = () => {
    const host = hostOf(page.url());
    return host ? { host } : {};
  };
  if (args.handoff) throw new NeedsUser('login_required', 'The user signs in on the desktop', detail());
  const { site, username, password } = args as { site?: string; username?: string; password?: string };
  if (!site || !username || !password) throw new BrowserToolError('browser_login needs a credentialId');
  const filled: ('username' | 'password')[] = [];
  let document = before;
  let output: unknown[] = [];
  for (let step = 0; step < 2; step++) {
    checkTab(page.url(), site);
    const [user, secret] = await loginFields(page);
    try {
      if (!secret && !(user && step === 0)) break;
      if (user && (step === 0 || (await user.evaluate(el => !el.value)))) {
        await fill(tabs, page, user, username);
        if (!filled.includes('username')) filled.push('username');
      }
      if (secret) {
        await fill(tabs, page, secret, password);
        filled.push('password');
      }
      const source = page.url();
      await tabs.press(page, 'Enter');
      output = await tabs.afterInput(page, source, document);
      if (secret) break;
    } finally {
      release(user ?? undefined);
      release(secret ?? undefined);
    }
    // A username-only step: wait for the password step (a new document, or the same one changing).
    if (!(await awaitPasswordStep(tabs, page))) break;
    document = await tabs.heldDocument(page);
  }
  if (!filled.length) throw new NeedsUser('login_required', 'No sign-in form was found', detail());
  const stillSignIn = filled.includes('password') && !(await signInGone(tabs, page));
  const value = (output[0] ?? { url: page.url() }) as Record<string, unknown>;
  return tabs.output({
    ...value,
    filled,
    submitted: true,
    ...(stillSignIn
      ? {
          stillSignInPage: true,
          hint: 'The sign-in form is still shown: the password may be wrong. Take a screenshot to read the message; if the password is wrong, call ui_request with type credential and this credentialId so the user can update it.',
        }
      : filled.includes('password')
        ? {}
        : {
            hint: 'Only the username step was found. Take a screenshot to see the next step; if it needs the user (a code, a passkey), call browser_login with handoff.',
          }),
  });
}

async function loginFields(page: Page): Promise<[Field, Field]> {
  connected();
  const found = await page.evaluateHandle(loginFieldsInPage);
  try {
    const field = async (index: string) => ((await found.getProperty(index)).asElement() as Field) ?? null;
    return [await field('0'), await field('1')];
  } finally {
    release(found);
  }
}

async function fill(tabs: Tabs, page: Page, field: ElementHandle<HTMLInputElement>, text: string) {
  connected();
  const state = await field.evaluate(focusFieldHelper);
  if (state === 'unfocused') throw new BrowserToolError('The sign-in field did not take focus; take a screenshot');
  if (state === 'unselected') {
    if (tabs.control.action) {
      await tabs.input(page, { kind: 'key', type: 'keyDown', key: 'Control' }, async () => {});
      await tabs.input(page, { kind: 'key', type: 'keyDown', key: 'a' }, async () => {});
      await tabs.input(page, { kind: 'key', type: 'keyUp', key: 'a' }, async () => {});
      await tabs.input(page, { kind: 'key', type: 'keyUp', key: 'Control' }, async () => {});
    } else await page.keyboard.press('Control+a');
  }
  await tabs.input(page, { kind: 'text', text }, () => page.keyboard.insertText(text));
}

/** After a username step: true once a password field shows, within about eight seconds. */
async function awaitPasswordStep(tabs: Tabs, page: Page): Promise<boolean> {
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      const [user, secret] = await loginFields(page);
      release(user ?? undefined);
      release(secret ?? undefined);
      if (secret) return true;
    } catch (error) {
      if (tabs.lost(error) || error instanceof BrowserCallEnded || !documentGone(error)) throw error;
      await tabs.loaded(page, 5_000);
    }
    await ended(page.waitForTimeout(400));
  }
  return false;
}

/** After submitting the password: true once no password field shows, within about five seconds. */
async function signInGone(tabs: Tabs, page: Page): Promise<boolean> {
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      const [user, secret] = await loginFields(page);
      release(user ?? undefined);
      release(secret ?? undefined);
      if (!secret) return true;
    } catch (error) {
      if (tabs.lost(error) || error instanceof BrowserCallEnded) throw error;
      if (!documentGone(error)) return true;
      await tabs.loaded(page, 5_000);
    }
    await ended(page.waitForTimeout(500));
  }
  return false;
}
