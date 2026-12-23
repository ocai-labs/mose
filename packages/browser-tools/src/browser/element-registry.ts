// Element ids from browser_snapshot: each id holds its DOM node, so it survives re-renders that keep the node,
// in-place URL changes and later snapshots; a re-rendered node is followed by its unique role and name.
import type { ElementHandle, JSHandle, Page } from 'playwright-core';
import { connected, release } from './call-scope.ts';
import {
  BrowserElementError,
  BrowserToolError,
  type ElementRecord,
  type ElementTarget,
  knownNodesHelper,
  pageElementsHelper,
} from './elements.ts';
import type { Tabs } from './tabs.ts';
import { LIMIT } from './tool-schemas.ts';

const REGISTRY_LIMIT = 2000;
interface ElementEntry {
  record: ElementRecord;
  node?: ElementHandle<Element> | undefined;
}
// Playwright's evaluate types cannot express a fixed helper that receives handles; the calls below pass one of these shapes.
const elementsInPage = pageElementsHelper as (target: unknown) => ReturnType<typeof pageElementsHelper>;
const knownNodesInPage = knownNodesHelper as (arg: unknown) => number[];
/** Element ids of one tab document. */
interface ElementRegistry {
  page: Page;
  document: JSHandle<Document>; // shared, owned by Tabs
  entries: Map<string, ElementEntry>;
}
/** Element ids issued so far. A runner shares one across its sessions, so a session recreated on handback
 * never reissues an id the model may still hold from before. */
export interface ElementIds {
  issued: number;
}

export class Elements {
  #registry: ElementRegistry | undefined;
  readonly #tabs: Tabs;
  readonly #ids: ElementIds;

  constructor(tabs: Tabs, ids: ElementIds) {
    this.#tabs = tabs;
    this.#ids = ids;
  }

  clear(): void {
    const registry = this.#registry;
    this.#registry = undefined;
    if (!registry) return;
    for (const entry of registry.entries.values()) release(entry.node);
  }

  /** Current geometry of a snapshot element, from its held DOM node; a node that was replaced is
   * followed only when exactly one visible element has the same role, name and type. */
  async locate(page: Page, id: string): Promise<ElementRecord> {
    const registry = this.#registry;
    const entry = registry?.page === page ? registry.entries.get(id) : undefined;
    // An id this session issued but no longer tracks belongs to an earlier document (or was pruned).
    if (!registry || !entry)
      throw new BrowserElementError(Number(id.slice(1)) <= this.#ids.issued ? 'expired' : 'unknown', id);
    const gone = async () => {
      if (await this.#tabs.isCurrent(registry.document)) return;
      if (this.#registry === registry) this.clear();
      throw new BrowserElementError('navigated', id);
    };
    const { role, name, type } = entry.record;
    if (entry.node) {
      let fresh: ElementRecord | undefined;
      try {
        fresh = (await entry.node.evaluate(pageElementsHelper)).elements[0];
      } catch (error) {
        if (this.#tabs.lost(error)) throw error;
        await gone();
        throw error;
      }
      // The same node: its name may change (live prices, counters), its kind may not.
      if (fresh && fresh.role === role && fresh.type === type) {
        entry.record = fresh;
        return fresh;
      }
    }
    await gone();
    if (!name) throw new BrowserElementError('stale', id);
    const matched = await page.evaluateHandle(elementsInPage, { role, name, ...(type ? { type } : {}) });
    try {
      const { elements } = await matched.evaluate(result => ({ elements: result.elements }));
      if (elements.length !== 1 || this.#registry !== registry) throw new BrowserElementError('stale', id);
      const node = (
        await (await matched.getProperty('nodes')).getProperty('0')
      ).asElement() as ElementHandle<Element> | null;
      release(entry.node);
      entry.node = node ?? undefined;
      entry.record = elements[0]!;
      return elements[0]!;
    } finally {
      release(matched);
    }
  }

  async #point(page: Page, id: string): Promise<[number, number]> {
    let previous: ElementRecord['rect'] | undefined;
    let stuck = 0;
    for (let attempt = 0; attempt < 12; attempt++) {
      // Re-read role/name/geometry after each wheel action: the page may re-render or scroll itself.
      const { rect, viewport, hit, point } = await this.locate(page, id);
      const x = rect.x + rect.width / 2;
      const y = rect.y + rect.height / 2;
      const inside = x >= 0 && y >= 0 && x < viewport.width && y < viewport.height;
      if (hit && (inside || point)) return point ? [point.x, point.y] : [x, y];
      // Already centred once and still covered: scrolling more will not uncover it.
      if (inside && attempt > 0) throw new BrowserElementError('covered', id);
      // A wheel at the element's edge of the viewport can land on something that does not scroll it
      // (a fixed header, the page behind a dialog): after a wheel that moved nothing, wheel mid-viewport.
      if (previous && previous.x === rect.x && previous.y === rect.y && ++stuck > 2) break;
      previous = rect;
      const clamp = (value: number, max: number) => Math.max(0, Math.min(value, max - 1));
      // Sideways only when the centre is off-screen sideways: a horizontal wheel on a page that cannot
      // scroll that way is an overscroll, which Chromium turns into history back/forward.
      const deltaX = x >= 0 && x < viewport.width ? 0 : Math.max(-4096, Math.min(4096, x - viewport.width / 2));
      const deltaY = Math.max(-4096, Math.min(4096, y - viewport.height / 2));
      const at = stuck
        ? [viewport.width / 2, viewport.height / 2]
        : [clamp(x, viewport.width), clamp(y, viewport.height)];
      await this.#tabs.input(page, { kind: 'wheel', x: at[0], y: at[1], deltaX, deltaY }, () =>
        page.mouse.wheel(deltaX, deltaY),
      );
      await page.waitForTimeout(50);
    }
    throw new BrowserToolError(
      `Could not scroll element ${/^e\d{1,9}$/.test(id) ? `${id} ` : ''}into view; scroll the page, or click by coordinate from a screenshot`,
    );
  }

  /** Moves the pointer onto the element. Hover can change the DOM or navigate, so geometry is
   * read again after moving, and the press happens only if the pointer is still on the element. */
  async aim(page: Page, id: string): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      await this.#tabs.move(page, await this.#point(page, id));
      const { rect, hit } = await this.locate(page, id);
      const [x, y] = this.#tabs.cursor;
      if (hit && x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height) return;
    }
    throw new BrowserElementError('stale', id);
  }

  async focus(page: Page, id: string): Promise<void> {
    await this.aim(page, id);
    await this.#tabs.mouse(page, 'mousePressed', 'left');
    await this.#tabs.mouse(page, 'mouseReleased', 'left');
  }

  async snapshot(page: Page): Promise<unknown[]> {
    let registry = this.#registry;
    if (registry && (registry.page !== page || !(await this.#tabs.isCurrent(registry.document)))) {
      this.clear();
      registry = undefined;
    }
    if (!registry) {
      const document = await this.#tabs.document(page);
      connected();
      registry = this.#registry = { page, document, entries: new Map() };
    }
    const result = await page.evaluateHandle(elementsInPage, { nodes: true } satisfies ElementTarget);
    try {
      const found = await result.evaluate(value => ({ elements: value.elements, truncated: value.truncated }));
      const nodes = await result.getProperty('nodes');
      const handles = [...(await nodes.getProperties()).entries()]
        .sort(([a], [b]) => Number(a) - Number(b))
        .map(([, handle]) => (handle.asElement() as ElementHandle<Element> | null) ?? undefined);
      // Same DOM node, same id: ids from an earlier snapshot of this document stay valid.
      const known = [...registry.entries].filter(([, entry]) => entry.node);
      const indexes = known.length
        ? await page.evaluate(knownNodesInPage, [nodes, known.map(([, entry]) => entry.node)])
        : [];
      if (this.#registry !== registry || !(await this.#tabs.isCurrent(registry.document))) {
        handles.forEach(release);
        throw new BrowserToolError(
          'The tab loaded a new document while the snapshot was taken; take the snapshot again',
        );
      }
      const value = {
        url: page.url(),
        title: (await page.title()).slice(0, 1024),
        elements: [] as { id: string; role: string; name: string; type?: string; empty?: boolean }[],
        truncated: found.truncated,
      };
      connected();
      const listed = new Set<string>();
      for (const [index, record] of found.elements.entries()) {
        const prior = (indexes[index] ?? -1) >= 0 ? known[indexes[index]!]![0] : undefined;
        const id = prior ?? `e${this.#ids.issued + 1}`;
        value.elements.push({
          id,
          role: record.role,
          name: record.name,
          ...(record.type ? { type: record.type } : {}),
          ...(record.empty !== undefined ? { empty: record.empty } : {}),
        });
        if (index >= 300 || Buffer.byteLength(JSON.stringify(value)) > LIMIT) {
          value.elements.pop();
          value.truncated = true;
          handles.slice(index).forEach(release);
          break;
        }
        listed.add(id);
        if (prior) {
          registry.entries.get(prior)!.record = record;
          release(handles[index]);
        } else {
          this.#ids.issued++;
          registry.entries.set(id, { record, ...(handles[index] ? { node: handles[index] } : {}) });
        }
      }
      // Bounded: forget the oldest ids that this snapshot no longer lists.
      for (const [id, entry] of registry.entries) {
        if (registry.entries.size <= REGISTRY_LIMIT) break;
        if (!listed.has(id)) {
          release(entry.node);
          registry.entries.delete(id);
        }
      }
      return this.#tabs.output(value);
    } finally {
      release(result);
    }
  }
}
