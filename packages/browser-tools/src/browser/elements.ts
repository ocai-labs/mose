/** Fixed, read-only DOM inspection. Paths, node handles and geometry stay inside BrowserSession;
 * callers can supply only an opaque snapshot id, never selectors or JavaScript.
 * Password controls are omitted before any name/value inspection. Other input
 * values are reduced in-page to a boolean and never cross CDP.
 */
export interface ElementRecord {
  path: number[];
  role: string;
  name: string;
  type?: string;
  empty?: boolean;
  rect: { x: number; y: number; width: number; height: number };
  viewport: { width: number; height: number };
  hit: boolean;
  /** Set when the centre is covered but this other point of the element is not. */
  point?: { x: number; y: number };
}
/** What the helper inspects: every candidate (capped), one node held by
 * BrowserSession, or every candidate with this role/name/type (uncapped scan, at most two results). */
export type ElementTarget = undefined | Element | { role: string; name: string; type?: string } | { nodes: true };

/** Fixed text built only from trusted facts (status, hostname, ids), never page text: the runner forwards it to the model. */
export class BrowserToolError extends Error {}
export type ElementErrorReason = 'stale' | 'unknown' | 'navigated' | 'expired' | 'covered';
export class BrowserElementError extends BrowserToolError {
  constructor(reason: ElementErrorReason, id?: string) {
    const element = id && /^e\d{1,9}$/.test(id) ? `element ${id}` : 'element';
    super(
      reason === 'stale'
        ? `stale ${element}: it is no longer on the page (removed or replaced); take a new snapshot and use the new ids`
        : reason === 'navigated'
          ? `stale ${element}: the tab loaded a new document since your snapshot; take a new snapshot`
          : reason === 'expired'
            ? `stale ${element}: it came from an earlier document or snapshot of this tab; take a new snapshot`
            : reason === 'covered'
              ? `The centre of ${element} is covered by another element (for example a dialog or banner); close or scroll past it, or click by coordinate from a screenshot`
              : `Unknown ${element} id; ids come from browser_snapshot on the current document, so take a new snapshot`,
    );
  }
}

/** In-page document identity: true only in the document the handle was taken from. */
export function currentDocumentHelper(): Document {
  return document;
}
export function isCurrentDocumentHelper(held: Document): boolean {
  return held === document;
}
/** For each freshly found node, its index among nodes an earlier snapshot already named (or -1), so ids stay per node. */
export function knownNodesHelper([fresh, known]: [Element[], Element[]]): number[] {
  return fresh.map(node => known.indexOf(node));
}

export function pageElementsHelper(target?: ElementTarget): {
  elements: ElementRecord[];
  truncated: boolean;
  nodes?: Element[];
} {
  const selector = 'a[href],button,input,select,textarea,[role],summary';
  const roles = new Set([
    'button',
    'link',
    'tab',
    'menuitem',
    'menuitemcheckbox',
    'menuitemradio',
    'checkbox',
    'radio',
    'textbox',
    'combobox',
    'listbox',
    'option',
    'switch',
    'slider',
    'spinbutton',
    'searchbox',
    'treeitem',
  ]);
  const clean = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, 120);
  const elements: ElementRecord[] = [];
  const nodes: Element[] = [];
  let truncated = false;
  let size = 0;
  // Duck-typed: Playwright passes a held node as the real Element, and unit tests run this without a DOM.
  const held = target && 'tagName' in target ? target : undefined;
  const query =
    target && !held && 'role' in target ? (target as { role: string; name: string; type?: string }) : undefined;
  const withNodes = !!target && 'nodes' in target;
  const candidates = held ? (held.isConnected ? [held] : []) : document.querySelectorAll(selector);
  for (const node of candidates) {
    const tag = node.tagName.toLowerCase();
    const type = tag === 'input' ? (node as HTMLInputElement).type : undefined;
    if (type === 'password' || type === 'hidden' || node.closest('[hidden],[inert],[aria-hidden="true"]')) continue;
    const style = getComputedStyle(node);
    const rect = node.getBoundingClientRect();
    if (
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      style.visibility === 'collapse' ||
      !rect.width ||
      !rect.height
    )
      continue;
    const explicit = node.getAttribute('role')?.split(/\s+/)[0];
    const role =
      explicit && roles.has(explicit)
        ? explicit
        : tag === 'a' && node.hasAttribute('href')
          ? 'link'
          : tag === 'button' ||
              tag === 'summary' ||
              (tag === 'input' && ['button', 'submit', 'reset', 'image'].includes(type!))
            ? 'button'
            : tag === 'select'
              ? 'combobox'
              : tag === 'textarea'
                ? 'textbox'
                : tag === 'input'
                  ? ({
                      checkbox: 'checkbox',
                      radio: 'radio',
                      range: 'slider',
                      number: 'spinbutton',
                      search: 'searchbox',
                    }[type!] ?? 'textbox')
                  : '';
    if (!role || (query && (role !== query.role || type !== query.type))) continue;
    const labelled = (node.getAttribute('aria-labelledby') ?? '')
      .split(/\s+/)
      .filter(Boolean)
      .map(id => document.getElementById(id)?.textContent ?? '')
      .join(' ');
    const labels =
      tag === 'input' || tag === 'select' || tag === 'textarea'
        ? Array.from((node as HTMLInputElement).labels ?? [])
            .map(label => label.textContent ?? '')
            .join(' ')
        : '';
    const name = clean(
      labelled ||
        node.getAttribute('aria-label') ||
        labels ||
        (['input', 'select', 'textarea'].includes(tag) ? '' : (node as HTMLElement).innerText) ||
        node.getAttribute('alt') ||
        node.getAttribute('title') ||
        node.getAttribute('placeholder') ||
        '',
    );
    if (query && name !== query.name) continue;
    const location: number[] = [];
    for (let child = node; child !== document.documentElement; ) {
      const parent = child.parentElement;
      if (!parent) break;
      location.unshift(Array.prototype.indexOf.call(parent.children, child));
      child = parent;
    }
    // Bound path length too, so pathological nesting cannot inflate CDP output.
    if (location.length > 64) {
      truncated = true;
      continue;
    }
    // Where a pointer reaches this element: the centre, else another visible part of it (a badge or
    // overlay can sit on the centre). Read-only hit tests; the click itself still goes through the console.
    // A pass-through element (pointer-events: none, like Google Flights' result-row links) is never a
    // pointer target itself: a person clicks the content laid out under it, and the event reaches their
    // shared container. Accepted only when that content shares the element's parent or grandparent and no
    // fixed, sticky, dialog or modal layer sits between them, so a backdrop or banner is never clicked through.
    const scopes =
      style.pointerEvents === 'none'
        ? [node.parentElement, node.parentElement?.parentElement].filter(
            (scope): scope is HTMLElement => !!scope && scope !== document.body && scope !== document.documentElement,
          )
        : [];
    const beneath = (hit: Element) => {
      const scope = scopes.find(candidate => candidate.contains(hit));
      for (let layer: Element | null = hit; scope && layer && layer !== scope; layer = layer.parentElement) {
        const { position } = getComputedStyle(layer);
        const kind = layer.getAttribute('role');
        if (
          position === 'fixed' ||
          position === 'sticky' ||
          layer.tagName === 'DIALOG' ||
          kind === 'dialog' ||
          kind === 'alertdialog' ||
          layer.getAttribute('aria-modal') === 'true'
        )
          return false;
      }
      return !!scope;
    };
    let point: { x: number; y: number } | undefined;
    let through: typeof point;
    for (const [fx, fy] of [
      [0.5, 0.5],
      [0.25, 0.5],
      [0.75, 0.5],
      [0.5, 0.25],
      [0.5, 0.75],
      [0.12, 0.5],
      [0.88, 0.5],
    ] as const) {
      const x = rect.x + rect.width * fx;
      const y = rect.y + rect.height * fy;
      const hit = document.elementFromPoint(x, y);
      if (hit && node.contains(hit)) {
        point = { x, y };
        break;
      }
      if (hit && !through && scopes.length && beneath(hit)) through = { x, y };
    }
    point ??= through;
    const record: ElementRecord = {
      path: location,
      role,
      name,
      ...(type
        ? { type, empty: (node as HTMLInputElement).value.length === 0 }
        : tag === 'textarea'
          ? { empty: (node as HTMLTextAreaElement).value.length === 0 }
          : {}),
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      viewport: { width: innerWidth, height: innerHeight },
      hit: !!point,
      ...(point && (point.x !== rect.x + rect.width / 2 || point.y !== rect.y + rect.height / 2) ? { point } : {}),
    };
    // A re-match only needs to know whether the name is unique, so it stops at two without a size cap.
    if (query) {
      elements.push(record);
      nodes.push(node);
      if (elements.length >= 2) break;
      continue;
    }
    const length = JSON.stringify(record).length;
    if (elements.length >= 300 || size + length > 24_000) {
      truncated = true;
      break;
    }
    elements.push(record);
    nodes.push(node);
    size += length;
  }
  return { elements, truncated, ...(withNodes || query ? { nodes } : {}) };
}

/** Test-only diagnostic (never wired into the tools): why the centre probe of `node` misses it.
 * Records only tags, explicit roles, styles and tree relations, never page text, names or values. */
export interface CoverRecord {
  tag: string;
  role: string;
  pointerEvents: string;
  cover?: { tag: string; role: string; position: string; pointerEvents: string; jsaction: boolean };
  /** ancestor: the probe passed through the element to one of its ancestors; overlay: a node in another
   * branch under a common ancestor below body; unrelated: the common ancestor is body or html. */
  relation: 'none' | 'inside' | 'ancestor' | 'overlay' | 'unrelated';
  /** Levels from the element and from the covering node up to their nearest common ancestor. */
  up: number;
  coverUp: number;
  /** The covering node's box contains the element's box. */
  spans: boolean;
  /** The covering node is or sits in a dialog, aria-modal or fixed-position layer. */
  modal: boolean;
  /** tag[role] of each node from the covering node up to the common ancestor (inclusive). */
  chain: string[];
}
export function coverDiagnosticHelper(node: Element): CoverRecord {
  const describe = (el: Element) =>
    `${el.tagName.toLowerCase()}${el.getAttribute('role') ? `[${el.getAttribute('role')!.split(/\s+/)[0]}]` : ''}${getComputedStyle(el).position === 'fixed' ? '!fixed' : ''}${el.hasAttribute('jsaction') ? '!js' : ''}`;
  const rect = node.getBoundingClientRect();
  const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
  const base: CoverRecord = {
    tag: node.tagName.toLowerCase(),
    role: node.getAttribute('role')?.split(/\s+/)[0] ?? '',
    pointerEvents: getComputedStyle(node).pointerEvents,
    relation: 'none',
    up: 0,
    coverUp: 0,
    spans: false,
    modal: false,
    chain: [],
  };
  if (!hit) return base;
  const style = getComputedStyle(hit);
  const box = hit.getBoundingClientRect();
  base.cover = {
    tag: hit.tagName.toLowerCase(),
    role: hit.getAttribute('role')?.split(/\s+/)[0] ?? '',
    position: style.position,
    pointerEvents: style.pointerEvents,
    jsaction: hit.hasAttribute('jsaction'),
  };
  base.spans = box.x <= rect.x && box.y <= rect.y && box.right >= rect.right && box.bottom >= rect.bottom;
  for (let el: Element | null = hit; el; el = el.parentElement) {
    if (
      el.getAttribute('role') === 'dialog' ||
      el.getAttribute('role') === 'alertdialog' ||
      el.getAttribute('aria-modal') === 'true' ||
      el.tagName === 'DIALOG' ||
      getComputedStyle(el).position === 'fixed'
    ) {
      base.modal = true;
      break;
    }
  }
  if (node.contains(hit)) return { ...base, relation: 'inside' };
  let common: Element | null = node;
  let up = 0;
  while (common && !common.contains(hit)) {
    common = common.parentElement;
    up++;
  }
  let coverUp = 0;
  for (let el: Element | null = hit; el && el !== common; el = el.parentElement) {
    base.chain.push(describe(el));
    coverUp++;
  }
  if (common) base.chain.push(describe(common));
  const relation =
    hit === common
      ? 'ancestor'
      : !common || common === document.body || common === document.documentElement
        ? 'unrelated'
        : 'overlay';
  return { ...base, relation, up, coverUp };
}
