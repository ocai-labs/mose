// The notices (agent.notify) and topic links: which notices pop up, the desktop notification in the
// background, at most three for ten seconds each, Open, and a review's link to a topic opening it in the page.
import { type AgentNotice, MAIN, topicHref } from '@mose/protocol';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TopicLink } from '@/components/markdown-links.tsx';
import { MessageMarkdown } from '@/components/message-markdown.tsx';
import { NoticeStack, openNotice } from '@/components/notify/notice-toasts.tsx';
import { INITIAL_STATE, MAX_TOASTS, toastAdded, toastDismissed } from '@/lib/connection/app-state.ts';
import { AppContext } from '@/lib/connection/context.ts';
import {
  CROSS_TAB_MS,
  type DesktopNotices,
  NOTICE_MS,
  type NoticeChannel,
  noticeId,
  noticeTitle,
  Session,
} from '@/lib/connection/session.ts';
import { desktopState, enableDesktop, type NotificationApi, type OptInStore } from '@/lib/desktop-notices.ts';
import { setLocale } from '@/lib/i18n.ts';
import { fakeTransport, settle, topicOf } from './helpers.tsx';

afterEach(() => {
  vi.useRealTimers();
  setLocale('en');
});

const notice = (change: Partial<AgentNotice> = {}): AgentNotice => ({
  kind: 'review',
  title: 'Morning review',
  text: 'LC 480 went to the interview topic.',
  at: '2026-12-07T07:01:00.000Z',
  conversation: MAIN,
  ...change,
});

/**
 * A session on an open socket, the page in front or not (page.show() brings it to the front), desktop notifications
 * allowed or not, and the other tabs as a channel the test speaks on (heard) and listens to (posted).
 */
async function openSession({ visible = true, allowed = false } = {}) {
  const shown: { notice: AgentNotice; click(): void }[] = [];
  const desktop: DesktopNotices = {
    allowed: () => allowed,
    show: (notice, click) => shown.push({ notice, click }),
  };
  const comeBack: (() => void)[] = [];
  const page = {
    visible,
    show() {
      page.visible = true;
      for (const listener of comeBack) listener();
    },
  };
  const posted: string[] = [];
  const hearers: ((id: string) => void)[] = [];
  const channel: NoticeChannel = { post: id => posted.push(id), onHeard: listener => hearers.push(listener) };
  const heard = (id: string) => {
    for (const listener of hearers) listener(id);
  };
  const { transport, sockets } = fakeTransport();
  const visibility = { visible: () => page.visible, onVisible: (listener: () => void) => comeBack.push(listener) };
  const session = new Session(transport, visibility, desktop, channel);
  session.start();
  await settle();
  const socket = sockets[0]!;
  socket.open();
  socket.receive({ t: 'chat.topics', topics: [topicOf('leetcode'), topicOf('trip')] });
  const receive = (change: Partial<AgentNotice> = {}) => socket.receive({ t: 'agent.notify', ...notice(change) });
  return { session, socket, page, shown, receive, posted, heard };
}

describe('the toasts state', () => {
  it('keeps the newest MAX_TOASTS, oldest first', () => {
    let state = INITIAL_STATE;
    for (const key of [1, 2, 3, 4]) state = toastAdded(state, { key, notice: notice() });
    expect(MAX_TOASTS).toBe(3);
    expect(state.toasts.map(toast => toast.key)).toEqual([2, 3, 4]);
  });

  it('drops a dismissed one, and leaves the state alone for one not showing', () => {
    const state = toastAdded(toastAdded(INITIAL_STATE, { key: 1, notice: notice() }), { key: 2, notice: notice() });
    expect(toastDismissed(state, 1).toasts.map(toast => toast.key)).toEqual([2]);
    expect(toastDismissed(state, 9)).toBe(state);
  });
});

describe('a notice', () => {
  it('does not pop up when its conversation is open and the page is in front', async () => {
    const { session, receive } = await openSession();
    receive();
    expect(session.store.get().toasts).toEqual([]);
  });

  it('pops up when another conversation is open, without a desktop notification while the page is in front', async () => {
    const { session, receive, shown } = await openSession({ allowed: true });
    session.open('leetcode');
    receive();
    expect(session.store.get().toasts.map(toast => toast.notice)).toEqual([notice()]);
    expect(shown).toEqual([]);
  });

  it('pops up with the page in the background, and shows a desktop notification only if allowed', async () => {
    const hidden = await openSession({ visible: false, allowed: false });
    const allowed = await openSession({ visible: false, allowed: true });
    vi.useFakeTimers();
    hidden.receive();
    vi.advanceTimersByTime(CROSS_TAB_MS);
    expect(hidden.session.store.get().toasts).toHaveLength(1);
    expect(hidden.shown).toEqual([]);

    allowed.session.open('trip');
    allowed.receive({ kind: 'reminder', title: 'Drink water', conversation: 'leetcode' });
    // It waits a moment for a tab in front to say it has the notice.
    expect(allowed.shown).toEqual([]);
    vi.advanceTimersByTime(CROSS_TAB_MS);
    expect(allowed.shown.map(entry => entry.notice.title)).toEqual(['Drink water']);
    // Clicking it opens the notice's conversation.
    allowed.shown[0]!.click();
    expect(allowed.session.store.get().current).toBe('leetcode');
  });

  it('sends no desktop notification from a tab in the background when a tab in front has it', async () => {
    const front = await openSession();
    front.receive();
    front.session.open('trip');
    front.receive({ conversation: 'leetcode', at: '2026-12-07T08:00:00.000Z' });
    // Kept quiet (main is open) or popped up, a tab in front tells the others.
    expect(front.posted).toEqual([
      noticeId(notice()),
      noticeId(notice({ conversation: 'leetcode', at: '2026-12-07T08:00:00.000Z' })),
    ]);

    const back = await openSession({ visible: false, allowed: true });
    vi.useFakeTimers();
    back.receive();
    back.heard(noticeId(notice()));
    back.receive({ conversation: 'leetcode' });
    vi.advanceTimersByTime(CROSS_TAB_MS);
    expect(back.shown.map(entry => entry.notice.conversation)).toEqual(['leetcode']);
    expect(back.posted).toEqual([]);
  });

  it('tells two notices of the same moment apart by their conversation', () => {
    expect(noticeId(notice())).not.toBe(noticeId(notice({ conversation: 'leetcode' })));
  });

  it("starts a notice's time only once the page is in front", async () => {
    const { session, receive, page } = await openSession({ visible: false });
    vi.useFakeTimers();
    receive({ title: 'one' });
    vi.advanceTimersByTime(NOTICE_MS * 3);
    expect(session.store.get().toasts).toHaveLength(1);
    page.show();
    vi.advanceTimersByTime(NOTICE_MS - 1);
    expect(session.store.get().toasts).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(session.store.get().toasts).toEqual([]);
  });

  it('closes once its conversation is shown, however it got there', async () => {
    const { session, receive } = await openSession();
    session.open('trip');
    receive({ conversation: 'leetcode', title: 'a' });
    receive({ conversation: MAIN, title: 'b' });
    const titles = () => session.store.get().toasts.map(toast => toast.notice.title);
    expect(titles()).toEqual(['a', 'b']);
    session.open('leetcode');
    expect(titles()).toEqual(['b']);
    session.store.set(state => ({ ...state, current: MAIN }));
    expect(titles()).toEqual([]);
  });

  it("calls the review by its own name in the page's language", () => {
    setLocale('zh');
    expect(noticeTitle(notice())).toBe('早上的回顾');
    expect(noticeTitle(notice({ kind: 'reminder', title: '喝水' }))).toBe('提醒：喝水');
  });

  it('shows at most three, each for NOTICE_MS', async () => {
    const { session, receive } = await openSession();
    session.open('trip');
    vi.useFakeTimers();
    receive({ title: 'one' });
    vi.advanceTimersByTime(NOTICE_MS / 2);
    for (const title of ['two', 'three', 'four']) receive({ title });
    const titles = () => session.store.get().toasts.map(toast => toast.notice.title);
    expect(titles()).toEqual(['two', 'three', 'four']);
    vi.advanceTimersByTime(NOTICE_MS / 2);
    expect(titles()).toEqual(['two', 'three', 'four']);
    vi.advanceTimersByTime(NOTICE_MS / 2);
    expect(titles()).toEqual([]);
  });

  it('closes when dismissed', async () => {
    const { session, receive } = await openSession({ visible: false });
    receive({ title: 'one' });
    receive({ title: 'two' });
    const [first] = session.store.get().toasts;
    session.dismissToast(first!.key);
    expect(session.store.get().toasts.map(toast => toast.notice.title)).toEqual(['two']);
  });

  it('opens its conversation and closes with Open; a topic that is gone says so', async () => {
    const { session, receive } = await openSession();
    session.open('trip');
    receive({ conversation: MAIN });
    receive({ conversation: 'leetcode' });
    receive({ conversation: 'deleted' });
    const [toMain, toTopic, toGone] = session.store.get().toasts;
    openNotice(session, toMain!);
    expect(session.store.get().current).toBe(MAIN);
    openNotice(session, toTopic!);
    expect(session.store.get().current).toBe('leetcode');
    openNotice(session, toGone!);
    expect(session.store.get().current).toBe('leetcode');
    expect(session.store.get().failure?.text).toBe('This side chat no longer exists.');
    expect(session.store.get().toasts).toEqual([]);
  });

  it('draws its heading, text and Open', async () => {
    const { session, receive } = await openSession({ visible: false });
    receive({ kind: 'reminder', title: 'Drink water', text: 'Time for a glass of water.' });
    const html = renderToStaticMarkup(
      <AppContext value={{ session }}>
        <NoticeStack />
      </AppContext>,
    );
    expect(html).toContain('Reminder: Drink water');
    expect(html).toContain('Time for a glass of water.');
    expect(html).toContain('>Open<');
  });
});

describe('a topic link', () => {
  it('stays a link to the topic in a message', () => {
    const html = renderToStaticMarkup(<MessageMarkdown text={`See [LeetCode](${topicHref('leet code')}).`} />);
    expect(html).toContain(`href="${topicHref('leet code')}"`);
    expect(html).not.toContain('target="_blank"');
  });

  it('opens the topic in the page instead of following the hash, or says it is gone', async () => {
    const { session } = await openSession();
    const click = (topic: string) => {
      const link = TopicLink({ topic, href: topicHref(topic), session, children: 'x' }) as ReactElement<{
        onClick(event: { preventDefault(): void }): void;
      }>;
      const preventDefault = vi.fn();
      link.props.onClick({ preventDefault });
      expect(preventDefault).toHaveBeenCalled();
    };
    click('leetcode');
    expect(session.store.get().current).toBe('leetcode');
    click('gone');
    expect(session.store.get().current).toBe('leetcode');
    expect(session.store.get().failure?.text).toBe('This side chat no longer exists.');
  });

  it('opens the topic here on a middle click too, instead of a new tab', async () => {
    const { session } = await openSession();
    const link = TopicLink({ topic: 'trip', href: topicHref('trip'), session, children: 'x' }) as ReactElement<{
      onAuxClick(event: { button: number; preventDefault(): void }): void;
    }>;
    const right = vi.fn();
    link.props.onAuxClick({ button: 2, preventDefault: right });
    expect(right).not.toHaveBeenCalled();
    expect(session.store.get().current).toBe(MAIN);
    const middle = vi.fn();
    link.props.onAuxClick({ button: 1, preventDefault: middle });
    expect(middle).toHaveBeenCalled();
    expect(session.store.get().current).toBe('trip');
  });
});

describe('desktop notifications', () => {
  /** The browser's Notification as far as the opt-in uses it: the user answers `answer` when asked. */
  const browser = (
    permission: NotificationPermission,
    answer: NotificationPermission = permission,
    callback = false,
  ) => {
    const api = {
      permission,
      asked: 0,
      requestPermission(done?: (permission: NotificationPermission) => void) {
        api.asked++;
        api.permission = answer;
        if (callback) {
          done?.(answer);
          return undefined;
        }
        return Promise.resolve(answer);
      },
    } satisfies NotificationApi & { asked: number };
    return api;
  };
  const storage = (): OptInStore & { items: Map<string, string> } => {
    const items = new Map<string, string>();
    return { items, getItem: key => items.get(key) ?? null, setItem: (key, value) => void items.set(key, value) };
  };

  it('stay off until the user clicks the button, even with the permission already granted', async () => {
    const api = browser('granted');
    const store = storage();
    expect(desktopState(api, store)).toBe('ask');
    expect(await enableDesktop(api, store)).toBe('on');
    expect(api.asked).toBe(0);
    expect(desktopState(api, store)).toBe('on');
    expect(desktopState(undefined, store)).toBe('unsupported');
  });

  it('ask the browser on the click, in either style, and say when it blocks them', async () => {
    const granted = browser('default', 'granted', true);
    expect(await enableDesktop(granted, storage())).toBe('on');
    expect(granted.asked).toBe(1);
    expect(await enableDesktop(browser('default', 'denied'), storage())).toBe('blocked');
    // Blocked before the click: the button still shows until clicked, then the hint.
    const denied = browser('denied');
    const store = storage();
    expect(desktopState(denied, store)).toBe('ask');
    expect(await enableDesktop(denied, store)).toBe('blocked');
    expect(denied.asked).toBe(0);
    // Closing the browser's question without an answer leaves the button.
    expect(await enableDesktop(browser('default'), storage())).toBe('ask');
  });
});
