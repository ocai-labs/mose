// Open tabs of the watched browser and who they belong to, for the page's tab strip and the tab cap.
// A tab is the user's when it was created while the user held control (their + button, or a link they
// opened during takeover); every other tab is the agent's, including pages a site opened on its own.

/** Agent tabs kept when the agent starts a browser call. One heavy page needs ~130 threads on top of
 * Chromium's ~120, and sites open tabs of their own that nothing closed, so they piled up for hours. */
export const MAX_AGENT_TABS = 3;

export type TabOwner = 'user' | 'agent';
export interface TabInfo {
  targetId: string;
  type: string;
  url: string;
  title: string;
}
export interface TabView {
  id: string;
  url: string;
  title: string;
  owner: TabOwner;
  active: boolean;
}

const isTab = (info: { type: string; url: string }) => info.type === 'page' && !info.url.startsWith('devtools://');

export class TabRegistry {
  #tabs = new Map<string, { url: string; title: string; owner: TabOwner; opened: number }>();
  #seq = 0;

  /** True if this created a tab. */
  created(info: TabInfo, owner: TabOwner): boolean {
    if (!isTab(info) || this.#tabs.has(info.targetId)) return false;
    this.#tabs.set(info.targetId, { url: info.url, title: info.title, owner, opened: ++this.#seq });
    return true;
  }
  /** True if a known tab changed. */
  changed(info: TabInfo): boolean {
    const tab = this.#tabs.get(info.targetId);
    if (!tab || (tab.url === info.url && tab.title === info.title)) return false;
    tab.url = info.url;
    tab.title = info.title;
    return true;
  }
  destroyed(targetId: string): boolean {
    return this.#tabs.delete(targetId);
  }
  has(targetId: string): boolean {
    return this.#tabs.has(targetId);
  }
  clear() {
    this.#tabs.clear();
  }

  /** In opening order, for the tab strip. */
  list(activeId: string | undefined): TabView[] {
    return [...this.#tabs]
      .sort(([, a], [, b]) => a.opened - b.opened)
      .map(([id, tab]) => ({ id, url: tab.url, title: tab.title, owner: tab.owner, active: id === activeId }));
  }

  /** Agent tabs to close, oldest first, so at most `max` remain; never a user tab or one in `keep`
   * (the tab in view, and the one the agent last acted on: the user may be viewing another). */
  excess(keep: (string | undefined)[], max = MAX_AGENT_TABS): string[] {
    const agent = this.list(undefined).filter(tab => tab.owner === 'agent');
    const closable = agent.filter(tab => !keep.includes(tab.id));
    return closable.slice(0, Math.max(0, agent.length - max)).map(tab => tab.id);
  }
}
