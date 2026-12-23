import type { Page } from 'playwright-core';
import { vi } from 'vitest';
import type { BrowserControl } from '../../../src/browser/control.ts';
import type { HandedBackChecks, PageEvidence } from '../../../src/browser/detection.ts';
import {
  currentDocumentHelper,
  type ElementRecord,
  isCurrentDocumentHelper,
  pageElementsHelper,
} from '../../../src/browser/elements.ts';
import { focusFieldHelper, loginFieldsHelper, pageEvidenceHelper } from '../../../src/browser/page-helpers.ts';
import { BrowserSession } from '../../../src/browser/tools.ts';

export const testUrl = 'https://fixture.test/form';
export const fakeControl: BrowserControl = { run: action => action() };
const destroyed = () => new Error('Execution context was destroyed, most likely because of a navigation');
/** A fake tab. Each ElementRecord object in `elements` stands for one DOM node: replacing the object
 * is a re-render with a new node, removing it disconnects the node. goto loads a new document;
 * pushState changes the URL in place. Handles behave like Playwright's: they die with their document. */
export function fakePage(initialUrl = testUrl) {
  let current = initialUrl;
  let documentId = 1;
  let closed = false;
  const evidence: Omit<PageEvidence, 'url'> = {
    title: 'Fixture',
    text: 'Visible fixture page',
    password: false,
    challenge: false,
  };
  const handlers = new Map<string, ((arg: unknown) => void)[]>();
  const elements: ElementRecord[] = [];
  /** The sign-in form browser.login finds: [username, password] fields, each { value } or null. */
  const login: { fields: [{ value: string } | null, { value: string } | null]; focused: string[] } = {
    fields: [null, null],
    focused: [],
  };
  const fire = () => {
    for (const cb of handlers.get('framenavigated') ?? []) cb(page);
  };
  type Handle = {
    value: unknown;
    evaluate: (fn: unknown, arg?: unknown) => Promise<unknown>;
    getProperty(name: string): Promise<Handle>;
    getProperties(): Promise<Map<string, Handle>>;
    asElement(): Handle | null;
    dispose(): Promise<void>;
  };
  const handle = (value: unknown, doc = documentId): Handle => {
    const alive = () => {
      if (doc !== documentId) throw destroyed();
    };
    const self: Handle = {
      value,
      evaluate: async (fn: unknown, arg?: unknown) => {
        alive();
        if (fn === isCurrentDocumentHelper) return true;
        if (fn === focusFieldHelper) {
          login.focused.push(value === login.fields[0] ? 'username' : 'password');
          return 'empty';
        }
        // Evidence read through the document handle goes through page.evaluate, which tests mock.
        if (fn === pageEvidenceHelper) return page.evaluate(fn);
        // A held node: its record while it is still in the page, nothing once removed.
        if (fn === pageElementsHelper)
          return {
            elements: elements.includes(value as ElementRecord) ? [structuredClone(value)] : [],
            truncated: false,
          };
        return (fn as (value: unknown, arg: unknown) => unknown)(structuredClone(value), arg);
      },
      getProperty: async (name: string) => {
        alive();
        return handle((value as Record<string, unknown>)[name], doc);
      },
      getProperties: async () => {
        alive();
        return new Map(Object.entries(value as object).map(([key, item]) => [key, handle(item, doc)]));
      },
      asElement: () => (value === null || value === undefined ? null : self),
      dispose: vi.fn(async () => {}),
    };
    return self;
  };
  const unwrap = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(unwrap)
      : value && typeof value === 'object' && 'evaluate' in value && 'value' in value
        ? (value as Handle).value
        : value;
  const select = (target?: unknown) => {
    const query = target as { role?: string; name?: string; type?: string; nodes?: true } | undefined;
    if (query?.role) {
      const matches = elements
        .filter(e => e.role === query.role && e.name === query.name && e.type === query.type)
        .slice(0, 2);
      return { elements: matches, truncated: false, nodes: matches };
    }
    return { elements, truncated: false, ...(query?.nodes ? { nodes: elements } : {}) };
  };
  const page = {
    evidence,
    login,
    handlers,
    elements,
    url: () => current,
    isClosed: () => closed,
    mainFrame: () => page,
    close: vi.fn(async () => {
      closed = true;
    }),
    get documentId() {
      return documentId;
    },
    title: vi.fn(async () => evidence.title),
    evaluate: vi.fn(async (helper?: unknown, arg?: unknown): Promise<unknown> => {
      if (helper === pageEvidenceHelper) return evidence;
      if (helper === pageElementsHelper) return structuredClone(select(arg));
      return (helper as (arg: unknown) => unknown)(unwrap(arg));
    }),
    evaluateHandle: vi.fn(async (helper?: unknown, arg?: unknown) => {
      if (helper === currentDocumentHelper) return handle({ document: documentId });
      if (helper === loginFieldsHelper) return handle([...login.fields]);
      if (helper === pageElementsHelper) {
        const result = select(arg);
        return handle({ ...result, elements: structuredClone(result.elements) });
      }
      throw new Error('unexpected evaluateHandle');
    }),
    screenshot: vi.fn(async () => Buffer.from('png')),
    goto: vi.fn(async (value: string) => {
      current = value;
      documentId++;
      fire();
      return null;
    }),
    /** history.pushState/replaceState: same document, new URL. */
    pushState: (value: string) => {
      current = new URL(value, current).href;
      fire();
    },
    goBack: vi.fn(async () => null),
    bringToFront: vi.fn(async () => {}),
    viewportSize: () => ({ width: 1280, height: 711 }),
    waitForTimeout: vi.fn(async () => {}),
    waitForEvent: vi.fn(async () => page),
    waitForLoadState: vi.fn(async () => {}),
    mouse: {
      move: vi.fn(async () => {}),
      down: vi.fn(async () => {}),
      up: vi.fn(async () => {}),
      click: vi.fn(async () => {}),
      wheel: vi.fn(async () => {}),
    },
    keyboard: {
      insertText: vi.fn(async () => {}),
      press: vi.fn(async () => {}),
      down: vi.fn(async () => {}),
      up: vi.fn(async () => {}),
    },
    on: vi.fn((event: string, cb: (arg: unknown) => void) => {
      handlers.set(event, [...(handlers.get(event) ?? []), cb]);
    }),
  };
  return { fake: page, page: page as unknown as Page };
}
export function setup(options: { control?: BrowserControl; urls?: string[]; handedBack?: HandedBackChecks } = {}) {
  const fakes = (options.urls ?? [testUrl]).map(fakePage);
  const close = vi.fn(async () => {});
  // A tab the browser opens itself (BrowserConnection.newPage) is blank, like Chromium's.
  const newPage = vi.fn(async () => {
    const opened = fakePage('about:blank');
    fakes.push(opened);
    return opened.page;
  });
  const session = new BrowserSession(
    { pages: () => fakes.map(fake => fake.page), newPage, close },
    options.control ?? fakeControl,
    undefined,
    options.handedBack,
  );
  return { session, close, fakes, newPage };
}
/** Calls tools by name the way a trusted caller (the future browser MCP server) does. */
export function dispatcher(session: BrowserSession) {
  return {
    async submit(name: string, args: Record<string, unknown>) {
      const tool = session.tools().find(item => item.name === name);
      if (!tool) throw new Error(`Unknown tool ${name}`);
      return { values: await tool.execute(args) };
    },
  };
}
