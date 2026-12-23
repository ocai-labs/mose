import { expect, it } from 'vitest';
import { BrowserView } from '../../src/browser-view.ts';
import { TEXT_FOCUS_EXPRESSION } from '../../src/console-rules.ts';
import { TakeoverArbiter } from '../../src/takeover.ts';

type Page = { activeElement: unknown; hasFocus?: boolean; visibilityState?: string };
// The expression runs in the page; here it runs against a stand-in document: the tab in front, focused, unless the
// test says otherwise.
const run = ({ activeElement, hasFocus = true, visibilityState = 'visible' }: Page) =>
  new Function('document', `return ${TEXT_FOCUS_EXPRESSION}`)({
    activeElement,
    hasFocus: () => hasFocus,
    visibilityState,
  }) as boolean;
const focused = (activeElement: unknown) => run({ activeElement });
const input = (type?: string, extra: object = {}) => ({
  tagName: 'INPUT',
  getAttribute: (name: string) => (name === 'type' ? (type ?? null) : null),
  ...extra,
});

it('shows the phone keyboard for text fields only', () => {
  expect(focused(null)).toBe(false);
  expect(focused({ tagName: 'BODY' })).toBe(false);
  expect(focused(input())).toBe(true);
  for (const type of ['text', 'email', 'password', 'search', 'url', 'tel', 'number', 'EMAIL'])
    expect(focused(input(type))).toBe(true);
  for (const type of ['checkbox', 'radio', 'submit', 'button', 'file', 'range', 'hidden'])
    expect(focused(input(type))).toBe(false);
  expect(focused(input('text', { readOnly: true }))).toBe(false);
  expect(focused(input('text', { disabled: true }))).toBe(false);
  expect(focused({ tagName: 'TEXTAREA' })).toBe(true);
  expect(focused({ tagName: 'TEXTAREA', readOnly: true })).toBe(false);
  expect(focused({ tagName: 'DIV', isContentEditable: true })).toBe(true);
});

it('looks through open shadow roots', () => {
  const field = input('email');
  expect(focused({ tagName: 'MY-LOGIN', shadowRoot: { activeElement: field } })).toBe(true);
  expect(focused({ tagName: 'MY-LOGIN', shadowRoot: { activeElement: null } })).toBe(false);
});

it('looks into same-origin frames, and a cross-origin frame shows none', () => {
  const frame = (inner: unknown) => ({ tagName: 'IFRAME', contentDocument: { activeElement: inner } });
  expect(focused(frame(input('search')))).toBe(true);
  // An old rich-text editor: a frame whose body is editable.
  expect(focused(frame({ tagName: 'BODY', isContentEditable: true }))).toBe(true);
  expect(focused(frame({ tagName: 'BODY' }))).toBe(false);
  expect(focused({ tagName: 'IFRAME', contentDocument: null })).toBe(false);
  expect(focused({ tagName: 'FRAME', contentDocument: { activeElement: frame(input()) } })).toBe(true);
});

it("shows the keyboard while the browser's own UI, the address bar, takes the page's focus", () => {
  // The address bar has the focus: the page's last focused element no longer takes the typing, whatever it was.
  for (const activeElement of [{ tagName: 'BODY' }, null, input('checkbox'), input()])
    expect(run({ activeElement, hasFocus: false })).toBe(true);
  // Enter in the address bar, or a tap on the page, gives the page its focus back.
  expect(run({ activeElement: { tagName: 'BODY' }, hasFocus: true })).toBe(false);
});

it('shows no keyboard for a tab behind another', () => {
  for (const hasFocus of [true, false])
    for (const activeElement of [{ tagName: 'BODY' }, input(), { tagName: 'DIV', isContentEditable: true }])
      expect(run({ activeElement, hasFocus, visibilityState: 'hidden' })).toBe(false);
});

/** A view on a page whose expression answers `value`; `changes` counts the states sent to clients. */
function view(value: unknown) {
  const arbiter = new TakeoverArbiter();
  let changes = 0;
  const v = new BrowserView({
    arbiter,
    watched: () => false,
    sendFrame: () => {},
    changed: () => changes++,
    log: () => {},
    leaseActive: () => false,
  });
  const asked: string[] = [];
  v.cdp.call = (async (method: string) => {
    asked.push(method);
    return { result: { value } };
  }) as typeof v.cdp.call;
  v.page = { targetId: 't', sessionId: 's', url: 'https://shop.example/', title: 'Shop' };
  return { v, arbiter, asked, changes: () => changes };
}

it('tells the clients only while the user holds the browser', async () => {
  const { v, arbiter, asked, changes } = view(true);
  await v.checkTextFocus();
  expect(v.textFocus).toBe(false);
  expect(asked).toEqual([]);
  arbiter.takeover();
  await v.checkTextFocus();
  expect(v.textFocus).toBe(true);
  expect(changes()).toBe(1);
  await v.checkTextFocus();
  expect(changes()).toBe(1);
  arbiter.release('https://shop.example/');
  await v.checkTextFocus();
  expect(v.textFocus).toBe(false);
  expect(changes()).toBe(2);
});

it('drops a focus the page reports after the user handed back meanwhile', async () => {
  const { v, arbiter } = view(true);
  arbiter.takeover();
  const call = v.cdp.call;
  v.cdp.call = (async (...args: Parameters<typeof call>) => {
    arbiter.release('https://shop.example/');
    return call(...args);
  }) as typeof call;
  await v.checkTextFocus();
  expect(v.textFocus).toBe(false);
});

it("shows no keyboard while the page's dialog waits, and does not ask the page then", async () => {
  const { v, arbiter, asked } = view(true);
  arbiter.takeover();
  await v.checkTextFocus();
  expect(v.textFocus).toBe(true);
  // A dialog opens: the address bar would seem focused (the page lost its focus), and the page runs no script.
  v.cdp.onEvent('Page.javascriptDialogOpening', { type: 'beforeunload', message: '' }, 's');
  expect(v.textFocus).toBe(false);
  asked.length = 0;
  await v.checkTextFocus();
  expect(v.textFocus).toBe(false);
  expect(asked).toEqual([]);
  v.cdp.onEvent('Page.javascriptDialogClosed', {}, 's');
  await v.checkTextFocus();
  expect(v.textFocus).toBe(true);
});
