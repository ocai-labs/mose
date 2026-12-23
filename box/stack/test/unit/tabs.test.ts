import { describe, expect, it } from 'vitest';
import { MAX_AGENT_TABS, TabRegistry } from '../../src/tabs.ts';

const page = (id: string, url = `https://${id}.example/`) => ({ targetId: id, type: 'page', url, title: id });

describe('TabRegistry', () => {
  it('lists page tabs in opening order with owner and the active one; ignores other targets', () => {
    const tabs = new TabRegistry();
    expect(tabs.created(page('a'), 'agent')).toBe(true);
    expect(tabs.created(page('b'), 'user')).toBe(true);
    expect(tabs.created(page('a'), 'user')).toBe(false);
    expect(
      tabs.created({ targetId: 'w', type: 'service_worker', url: 'https://a.example/sw.js', title: '' }, 'agent'),
    ).toBe(false);
    expect(
      tabs.created({ targetId: 'd', type: 'page', url: 'devtools://devtools/inspector.html', title: '' }, 'agent'),
    ).toBe(false);
    expect(tabs.list('b')).toEqual([
      { id: 'a', url: 'https://a.example/', title: 'a', owner: 'agent', active: false },
      { id: 'b', url: 'https://b.example/', title: 'b', owner: 'user', active: true },
    ]);
    expect(tabs.changed({ ...page('a'), url: 'https://a.example/next', title: 'Next' })).toBe(true);
    expect(tabs.changed({ ...page('a'), url: 'https://a.example/next', title: 'Next' })).toBe(false);
    expect(tabs.destroyed('a')).toBe(true);
    expect(tabs.list(undefined).map(tab => tab.id)).toEqual(['b']);
  });

  it('closes only the oldest agent tabs beyond the cap, never a kept tab or a user tab', () => {
    const tabs = new TabRegistry();
    expect(MAX_AGENT_TABS).toBe(3);
    tabs.created(page('a1'), 'agent');
    tabs.created(page('u1'), 'user');
    tabs.created(page('a2'), 'agent');
    tabs.created(page('u2'), 'user');
    tabs.created(page('a3'), 'agent');
    expect(tabs.excess(['a1'])).toEqual([]);
    tabs.created(page('a4'), 'agent');
    tabs.created(page('a5'), 'agent');
    // Five agent tabs, a1 in view: close the two oldest others.
    expect(tabs.excess(['a1'])).toEqual(['a2', 'a3']);
    expect(tabs.excess(['u1'])).toEqual(['a1', 'a2']);
    // The user views their own tab while the agent works in a1: a1 stays.
    expect(tabs.excess(['u1', 'a1'])).toEqual(['a2', 'a3']);
    for (const id of ['u3', 'u4', 'u5']) tabs.created(page(id), 'user');
    expect(tabs.excess(['u1', undefined])).toEqual(['a1', 'a2']);
  });
});
