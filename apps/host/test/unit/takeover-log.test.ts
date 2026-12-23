// The Takeovers tab's log, kept in main's meta of a real TranscriptStore: the user taking the browser opens
// an entry and giving it back closes it, newest first and at most `max`; a lost console changes nothing; an entry
// left open by a restart closes when the agent is reported holding it; an unreadable stored list is dropped.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ChatItem, MAIN } from '@mose/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { TakeoverLog, takeoverAbout } from '../../src/browser/takeover-log.ts';
import { TranscriptStore } from '../../src/chat/transcript.ts';

const T0 = Date.parse('2026-12-07T01:00:00.000Z');
const KEY = 'takeovers';
const iso = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();

const open: TranscriptStore[] = [];
afterEach(() => {
  for (const store of open.splice(0)) store.close();
});

function setup(options: { path?: string; max?: number } = {}) {
  const path = options.path ?? join(mkdtempSync(join(tmpdir(), 'mose-takeovers-')), 'transcript.db');
  const store = new TranscriptStore(path);
  open.push(store);
  let now = T0;
  const logs: string[] = [];
  const meta = { get: () => store.getMeta(MAIN, KEY), set: (value: string) => store.setMeta(MAIN, KEY, value) };
  const make = () => new TakeoverLog(meta, options.max, { now: () => now, log: line => void logs.push(line) });
  return {
    path,
    store,
    logs,
    log: make(),
    make,
    at(minutes: number) {
      now = T0 + minutes * 60_000;
    },
    close() {
      store.close();
      open.splice(open.indexOf(store), 1);
    },
  };
}

describe('TakeoverLog', () => {
  it('opens an entry when the user takes the browser and closes it when they give it back', () => {
    const t = setup();
    expect(t.log.holderChanged('agent')).toBe(false);
    expect(t.log.list()).toEqual([]);
    t.at(1);
    expect(t.log.holderChanged('user', 'topic-1')).toBe(true);
    expect(t.log.list()).toEqual([{ tookOverAt: iso(1), conversation: 'topic-1' }]);
    t.at(4);
    expect(t.log.holderChanged('agent')).toBe(true);
    expect(t.log.list()).toEqual([{ tookOverAt: iso(1), returnedAt: iso(4), conversation: 'topic-1' }]);
    expect(t.log.holderChanged('agent')).toBe(false);
  });

  it("keeps the page (without its query) and the wait's reason, also when a repeat adds the conversation", () => {
    const t = setup();
    t.at(1);
    const about = { url: 'https://shop.test/login?token=abc#x', reason: ' The site shop.test needs you to sign in ' };
    expect(t.log.holderChanged('user', 'topic-1', about)).toBe(true);
    expect(t.log.list()).toEqual([
      {
        tookOverAt: iso(1),
        conversation: 'topic-1',
        url: 'https://shop.test/login',
        reason: 'The site shop.test needs you to sign in',
      },
    ]);
    t.at(2);
    t.log.holderChanged('agent');
    t.at(3);
    expect(t.log.holderChanged('user', undefined, { url: 'javascript:alert(1)', reason: '' })).toBe(true);
    expect(t.log.list()[0]).toEqual({ tookOverAt: iso(3) });
    expect(t.log.holderChanged('user', 'topic-2', { url: 'http://a.test/p', reason: 'x'.repeat(400) })).toBe(true);
    expect(t.log.list()[0]).toEqual({
      tookOverAt: iso(3),
      conversation: 'topic-2',
      url: 'http://a.test/p',
      reason: 'x'.repeat(300),
    });
  });

  it('lists newest first, one open entry at a time', () => {
    const t = setup();
    t.at(1);
    t.log.holderChanged('user');
    t.at(2);
    expect(t.log.holderChanged('user')).toBe(false);
    t.log.holderChanged('agent');
    t.at(5);
    t.log.holderChanged('user', MAIN);
    expect(t.log.list()).toEqual([
      { tookOverAt: iso(5), conversation: MAIN },
      { tookOverAt: iso(1), returnedAt: iso(2) },
    ]);
  });

  it('adds the conversation an open entry was missing, and never replaces one', () => {
    const t = setup();
    t.log.holderChanged('user');
    expect(t.log.holderChanged('user', 'topic-1')).toBe(true);
    expect(t.log.holderChanged('user', 'topic-2')).toBe(false);
    expect(t.log.list()).toEqual([{ tookOverAt: iso(0), conversation: 'topic-1' }]);
  });

  it('agent → user → none → agent: a lost console leaves the entry open until the agent is reported', () => {
    const t = setup();
    t.log.holderChanged('agent');
    t.at(1);
    t.log.holderChanged('user');
    t.at(2);
    expect(t.log.holderChanged(undefined)).toBe(false);
    expect(t.log.list()).toEqual([{ tookOverAt: iso(1) }]);
    t.at(3);
    t.log.holderChanged('agent');
    expect(t.log.list()).toEqual([{ tookOverAt: iso(1), returnedAt: iso(3) }]);
  });

  it('user → none → user stays one entry', () => {
    const t = setup();
    t.log.holderChanged('user');
    t.log.holderChanged(undefined);
    t.at(1);
    t.log.holderChanged('user');
    expect(t.log.list()).toEqual([{ tookOverAt: iso(0) }]);
  });

  it('keeps at most max entries, dropping the oldest', () => {
    const t = setup({ max: 3 });
    for (let i = 0; i < 5; i++) {
      t.at(i * 2);
      t.log.holderChanged('user');
      t.at(i * 2 + 1);
      t.log.holderChanged('agent');
    }
    expect(t.log.list().map(e => e.tookOverAt)).toEqual([iso(8), iso(6), iso(4)]);
    expect(JSON.parse(t.store.getMeta(MAIN, KEY) ?? '[]')).toHaveLength(3);
  });

  it('keeps the list across a restart, and closes an entry left open once the agent holds the browser', () => {
    const first = setup();
    first.at(1);
    first.log.holderChanged('user', 'topic-1');
    first.at(2);
    first.log.holderChanged('agent');
    first.at(3);
    first.log.holderChanged('user');
    first.close();

    const second = setup({ path: first.path });
    expect(second.log.list()).toEqual([
      { tookOverAt: iso(3) },
      { tookOverAt: iso(1), returnedAt: iso(2), conversation: 'topic-1' },
    ]);
    second.at(10);
    second.log.holderChanged('agent');
    expect(second.make().list()[0]).toEqual({ tookOverAt: iso(3), returnedAt: iso(10) });
  });

  it('drops a stored list it cannot read, and logs it', () => {
    const t = setup();
    t.store.setMeta(MAIN, KEY, '{not json');
    const log = t.make();
    expect(log.list()).toEqual([]);
    expect(t.logs[0]).toMatch(/^\[takeover\] the stored takeovers were unreadable/);
    t.store.setMeta(MAIN, KEY, JSON.stringify([{ tookOverAt: 5 }]));
    expect(t.make().list()).toEqual([]);
    expect(t.logs).toHaveLength(2);
  });

  it('hands out copies', () => {
    const t = setup();
    t.log.holderChanged('user');
    const list = t.log.list();
    (list[0] as { conversation?: string }).conversation = 'changed';
    expect(t.log.list()).toEqual([{ tookOverAt: iso(0) }]);
  });
});

describe('takeoverAbout', () => {
  const step = (url: string): ChatItem => ({
    id: url,
    kind: 'tool',
    turnId: 't',
    tool: 'browser_navigate',
    done: true,
    presentation: { title: 'Open page', status: 'done', url },
  });
  const items: Record<string, ChatItem[]> = {
    'topic-1': [step('https://a.test/one'), step('https://a.test/two')],
    main: [step('https://m.test/')],
  };
  const browser = (waiting: string | undefined, owner: string | undefined) => ({
    waitingConversation: waiting,
    owner,
    waitingIn: (conversation: string) =>
      conversation === waiting ? { text: 'The site a.test needs you to sign in' } : undefined,
  });
  const read = (conversation: string) => items[conversation] ?? [];

  it("takes the page the console says, else the waiting (or owning) conversation's latest browser step", () => {
    expect(takeoverAbout(browser('topic-1', 'topic-1'), read, 'https://shown.test/x')).toEqual({
      url: 'https://shown.test/x',
      reason: 'The site a.test needs you to sign in',
    });
    expect(takeoverAbout(browser('topic-1', 'topic-1'), read, '')).toEqual({
      url: 'https://a.test/two',
      reason: 'The site a.test needs you to sign in',
    });
    // No wait: the user took it on their own; the page is the owner's.
    expect(takeoverAbout(browser(undefined, 'main'), read)).toEqual({ url: 'https://m.test/' });
    expect(takeoverAbout(browser(undefined, undefined), read)).toEqual({});
  });
});
