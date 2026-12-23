// Scheduled reminders and tasks in the conversation: the reminder card, a run's header, where they sit among the
// rows, the schedules list in the app state, schedule.action, and a quiet run the host drops with a fresh chat.reset.
import { type ChatItem, MAIN, type RunStatus, type ScheduleView, type ServerMessage } from '@mose/protocol';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { sentJump } from '@/components/chat-view/messages.tsx';
import { ReminderCard, RunHeader } from '@/components/chat-view/schedule-cards.tsx';
import { messageSeparators } from '@/lib/chat/message-time.ts';
import { type ReminderItem, type RunItem, reminderLateLine } from '@/lib/chat/schedule.ts';
import { chatEntries } from '@/lib/chat/stream.ts';
import { typingShown } from '@/lib/chat/turn.ts';
import { appReducer, INITIAL_STATE, linkChanged, schedulesIn } from '@/lib/connection/app-state.ts';
import { type ChatState, chatReducer, EMPTY_CHAT } from '@/lib/connection/chat-slice.ts';
import { hostErrorText, Session } from '@/lib/connection/session.ts';
import { formatAt } from '@/lib/format.ts';
import { setLocale } from '@/lib/i18n.ts';
import { agent, at, fakeTransport, renderMessages, settle, step, turnOf, user } from './helpers.tsx';

afterEach(() => setLocale('en'));

const reminder = (extra: Partial<ReminderItem> = {}): ReminderItem => ({
  id: 'r1',
  kind: 'reminder',
  scheduleId: 's1',
  title: 'Drink water',
  text: 'Time for a glass of water.',
  at,
  ...extra,
});
const run = (extra: Partial<RunItem> = {}): RunItem => ({
  id: 'run1',
  kind: 'run',
  scheduleId: 's2',
  title: 'Watch domain prices',
  turnId: 'turn-run',
  at,
  n: 3,
  ...extra,
});
const schedule = (id: string, conversation: string, extra: Partial<ScheduleView> = {}): ScheduleView => ({
  id,
  conversation,
  title: `Schedule ${id}`,
  kind: 'task',
  status: 'active',
  text: 'Check the page.',
  when: 'Every 15 minutes',
  ends: 'No end',
  runCount: 0,
  ...extra,
});

describe('the reminder card', () => {
  // Due 25 minutes before it went off, the same day.
  const slot = '2026-12-01T09:35:00Z';
  const due = formatAt(slot, undefined, { hour: 'numeric', minute: '2-digit' });

  it('shows its title, message and time; a late one when it was due', () => {
    const html = renderToStaticMarkup(<ReminderCard item={reminder({ late: true, slot })} />);
    expect(html).toContain('Drink water');
    expect(html).toContain('Time for a glass of water.');
    expect(html).toContain(`<time dateTime="${at}">Reminder · `);
    expect(html).toContain(`>Sent late · was due ${due}</span>`);
  });

  it('has no late line on time, and does not repeat a message that is its title', () => {
    const html = renderToStaticMarkup(<ReminderCard item={reminder({ text: '  Drink   water ' })} />);
    expect(html.match(/Drink water/g)).toHaveLength(2); // the title and its tooltip, not a message under it
    expect(html).not.toContain('Sent late');
    expect(html).not.toContain('data-late');
    // A slot without late, or late without a usable slot, says nothing either.
    expect(reminderLateLine(reminder({ slot }))).toBeUndefined();
    expect(reminderLateLine(reminder({ late: true }))).toBeUndefined();
    expect(reminderLateLine(reminder({ late: true, slot: 'soon' }))).toBeUndefined();
  });

  it('names the day too when it was due on another day', () => {
    const line = reminderLateLine(reminder({ late: true, slot: '2026-11-20T09:00:00Z' }), 'UTC');
    expect(line).toMatch(/^Sent late · was due Nov 20, 2026 9:00\sAM$/);
    expect(reminderLateLine(reminder({ late: true, slot }), 'UTC')).toMatch(/^Sent late · was due 9:35\sAM$/);
  });

  it('reads in Chinese', () => {
    setLocale('zh');
    const html = renderToStaticMarkup(<ReminderCard item={reminder({ late: true, slot })} />);
    expect(html).toContain('提醒 · ');
    expect(html).toContain('迟到提醒 · 原定 ');
  });
});

describe('a scheduled run’s header', () => {
  it('names the task and its run number, with no badge while it runs', () => {
    const html = renderToStaticMarkup(<RunHeader item={run()} />);
    expect(html).toContain('Scheduled · Watch domain prices · #3');
    expect(html).not.toContain('data-status');
    expect(html).not.toContain('Late');
  });

  it('marks a late run and a Run now', () => {
    const html = renderToStaticMarkup(<RunHeader item={run({ late: true, manual: true })} />);
    expect(html).toContain('· Late');
    expect(html).toContain('· Run manually');
  });

  const labels: [RunStatus, string, string][] = [
    ['done', 'Done', '完成'],
    ['no_change', 'No changes', '没有变化'],
    ['needs_user', 'Needs you', '需要你处理'],
    ['blocked', 'Blocked', '受阻'],
    ['failed', 'Failed', '失败'],
    ['skipped', 'Skipped', '已跳过'],
    ['sent', 'Sent', '已发送'],
  ];
  it.each(labels)('shows the %s status as a badge, in English and Chinese', (status, english, chinese) => {
    const html = renderToStaticMarkup(<RunHeader item={run({ status })} />);
    expect(html).toContain(`data-status="${status}"`);
    expect(html).toContain(`>${english}</span>`);
    setLocale('zh');
    const zh = renderToStaticMarkup(<RunHeader item={run({ status })} />);
    expect(zh).toContain(`>${chinese}</span>`);
    expect(zh).toContain('定时任务 · Watch domain prices · 第 3 次');
  });
});

describe('reminders and runs among the rows', () => {
  const items: ChatItem[] = [
    user('u1', 'Remind me to drink water'),
    agent('a1', 'Okay.', { turnId: 'turn-1', phase: 'final_answer' }),
    reminder(),
    run(),
    step('s1', 'browser_navigate', { turnId: 'turn-run' }),
    agent('c1', 'Price page open, reading it.', { turnId: 'turn-run', phase: 'commentary' }),
    step('s2', 'browser_read_page', { turnId: 'turn-run' }),
    agent('a2', 'example.com dropped to $18.', { turnId: 'turn-run', phase: 'final_answer' }),
  ];

  it('keeps them in order, each its own row, the run’s steps grouped after its header', () => {
    const entries = chatEntries(items);
    expect(
      entries.map(entry => (entry.type === 'message' ? `${entry.item.kind}:${entry.item.id}` : entry.type)),
    ).toEqual(['user:u1', 'agent:a1', 'reminder:r1', 'run:run1', 'steps', 'agent:a2']);
    const steps = entries[4];
    expect(steps?.type === 'steps' && steps.notes.map(note => note.text)).toEqual(['Price page open, reading it.']);
  });

  it('draws the card, the header and the run’s answer in order; the browser card is titled by the run', () => {
    const html = renderMessages(turnOf('idle'), items);
    const order = [
      'Okay.',
      'Time for a glass of water.',
      'Scheduled · Watch domain prices · #3',
      'example.com dropped',
    ].map(text => html.indexOf(text));
    expect(order.every(index => index >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(html).toContain('title="Watch domain prices"');
  });

  it('shows the typing dots under a run’s header while its turn is busy, and a reminder does not decide them', () => {
    expect(typingShown(turnOf('thinking'), [agent('a1', 'Okay.'), run()])).toBe(true);
    expect(typingShown(turnOf('idle'), [run()])).toBe(false);
    // A reminder that went off right after the answer, while the turn winds down: still no dots.
    expect(typingShown(turnOf('thinking'), [agent('a1', 'Okay.', { phase: 'final_answer' }), reminder()])).toBe(false);
    // …and after the user's message it does not hide them.
    expect(typingShown(turnOf('thinking'), [user('u1', 'Hi'), reminder()])).toBe(true);
  });

  it('a reminder going off mid-run splits its steps: the later ones are the live card, the earlier one is not', () => {
    const picture = 'data:image/png;base64,AAAA';
    const split: ChatItem[] = [
      run(),
      step('s1', 'browser_navigate', {
        turnId: 'turn-run',
        presentation: { title: 'Open page', status: 'done', thumbnail: picture },
      }),
      reminder(),
      step('s2', 'browser_read_page', { turnId: 'turn-run', done: false, presentation: { title: 'Read page' } }),
    ];
    const entries = chatEntries(split);
    expect(entries.map(entry => (entry.type === 'steps' ? `steps:${entry.id}` : entry.item.id))).toEqual([
      'run1',
      'steps:s1',
      'r1',
      'steps:s2',
    ]);
    const html = renderMessages(turnOf('working', { turnId: 'turn-run', canInterrupt: true }), split);
    // Two cards, both titled by the run; only the newer one is live (its status line, Stop, Open browser).
    expect(html.match(/title="Watch domain prices"/g)).toHaveLength(2);
    const [earlier, later] = html.split('Time for a glass of water.');
    expect(earlier).toContain('Open preview');
    expect(earlier).not.toContain('role="status"');
    expect(earlier).not.toContain('Open browser<');
    expect(later).toContain('role="status"');
    expect(later).toContain('Open browser<');
    expect(later).toContain('aria-label="Stop browser task"');
  });

  it('puts the time line before a run’s header, not between it and its answer', () => {
    const later = '2026-12-01T15:00:00Z';
    const separators = messageSeparators([
      user('u1', 'Hi'),
      run({ at: later }),
      agent('a2', 'Nothing new.', { at: '2026-12-01T15:01:00Z' }),
    ]);
    expect([...separators.keys()]).toEqual(['u1', 'run1']);
  });
});

describe('the schedules list', () => {
  const list = [schedule('s1', MAIN), schedule('s2', 't1'), schedule('s3', MAIN, { kind: 'reminder' })];

  it('is held as the host last sent it, and read per conversation', () => {
    expect(INITIAL_STATE.schedules).toEqual([]);
    const state = appReducer(INITIAL_STATE, { t: 'schedules', schedules: list });
    expect(state.schedules).toBe(list);
    expect(schedulesIn(state.schedules, MAIN).map(entry => entry.id)).toEqual(['s1', 's3']);
    expect(schedulesIn(state.schedules, 't1').map(entry => entry.id)).toEqual(['s2']);
    // A new list replaces it whole; going offline keeps the last one shown.
    const next = appReducer(state, { t: 'schedules', schedules: [list[1]!] });
    expect(next.schedules.map(entry => entry.id)).toEqual(['s2']);
    expect(linkChanged(next, 'connecting').schedules).toBe(next.schedules);
  });
});

describe('schedule.action', () => {
  async function open() {
    const { transport, sockets } = fakeTransport({ retryMs: 5 });
    const session = new Session(transport);
    session.start();
    await settle();
    const socket = sockets[0]!;
    socket.open();
    return { session, socket };
  }

  it('sends the action with a requestId; the host’s schedules shows the result', async () => {
    const { session, socket } = await open();
    expect(session.scheduleAction('s1', 'pause')).toBe(true);
    const sent = socket.sent.at(-1) as Record<string, unknown>;
    expect(sent).toMatchObject({ t: 'schedule.action', scheduleId: 's1', action: 'pause' });
    expect(sent.requestId).toEqual(expect.any(String));
    socket.receive({ t: 'schedules', schedules: [schedule('s1', MAIN, { status: 'paused' })] });
    expect(session.store.get().schedules[0]?.status).toBe('paused');
  });

  it('shows the host’s refusal as the failure toast, in the page’s language', async () => {
    const { session, socket } = await open();
    session.scheduleAction('gone', 'runNow');
    const { requestId } = socket.sent.at(-1) as { requestId: string };
    socket.receive({ t: 'error', code: 'input', message: 'This schedule no longer exists.', requestId });
    expect(session.store.get().failure?.text).toBe('This schedule no longer exists.');
    setLocale('zh');
    socket.receive({ t: 'error', code: 'input', message: 'It is already running.', requestId });
    expect(session.store.get().failure?.text).toBe('它已经在运行了。');
    // One the page does not know is shown as the host wrote it.
    socket.receive({ t: 'error', code: 'input', message: 'Something new went wrong.', requestId });
    expect(session.store.get().failure?.text).toBe('Something new went wrong.');
    session.dismissFailure();
  });

  const refusals: [string, string][] = [
    ['It is already running.', '它已经在运行了。'],
    ['It cannot run right now; try again in a moment.', '现在没法运行，请稍后再试。'],
    ['No model is set up.', '还没有设置模型。'],
    ['This schedule no longer exists.', '这个定时任务已经不存在了。'],
    ['This schedule has ended.', '这个定时任务已经结束了。'],
    ['Schedules are not available yet.', '定时任务暂时还不能用。'],
  ];
  it.each(refusals)('translates the host’s “%s”', (english, chinese) => {
    expect(hostErrorText(english)).toBe(english);
    setLocale('zh');
    expect(hostErrorText(english)).toBe(chinese);
  });

  it('says so when offline, and sends nothing', async () => {
    const { session, socket } = await open();
    socket.drop();
    const before = socket.sent.length;
    expect(session.scheduleAction('s1', 'cancel')).toBe(false);
    expect(socket.sent).toHaveLength(before);
    expect(session.store.get().failure?.text).toBe('Not connected');
    session.dismissFailure();
  });
});

describe('a quiet run dropped with a fresh chat.reset', () => {
  const reset = (items: ChatItem[], more: boolean): ServerMessage => ({
    t: 'chat.reset',
    items,
    more,
    turn: turnOf('idle'),
  });
  const ids = (chat: ChatState) => chat.items.map(item => item.id);
  const older = Array.from({ length: 4 }, (_, index) => user(`o${index}`, `Older ${index}`));
  const quiet = [run(), step('s1', 'browser_read_page', { turnId: 'turn-run' }), agent('a9', 'Nothing new.')];

  it('loses the run’s items and keeps the older pages the reader scrolled in', () => {
    const held: ChatState = { ...EMPTY_CHAT, loaded: true, more: true, items: [...older, user('u1', 'Hi'), ...quiet] };
    // The host's newest page now ends before the run, so it begins a little earlier than before.
    const chat = chatReducer(held, reset([...older.slice(2), user('u1', 'Hi')], true));
    expect(ids(chat)).toEqual(['o0', 'o1', 'o2', 'o3', 'u1']);
    expect(chat.more).toBe(true);
  });

  it('takes the page whole when it begins before what is held (the older items come in above)', () => {
    const held: ChatState = { ...EMPTY_CHAT, loaded: true, more: true, items: [older[3]!, user('u1', 'Hi'), ...quiet] };
    const chat = chatReducer(held, reset([older[2]!, older[3]!, user('u1', 'Hi')], true));
    expect(ids(chat)).toEqual(['o2', 'o3', 'u1']);
  });

  it('does not bring the reader to the end when the user’s own older message is left last', () => {
    const before = chatEntries([user('u1', 'Hi'), ...quiet]);
    const after = chatEntries([user('u1', 'Hi')]);
    const seen = sentJump(undefined, before).newest;
    expect(seen).toBe('u1');
    expect(sentJump(seen, after)).toEqual({ newest: 'u1', jump: false });
    // The user's own new message still does.
    expect(sentJump(seen, chatEntries([user('u1', 'Hi'), user('u2', 'And now?')]))).toEqual({
      newest: 'u2',
      jump: true,
    });
  });
});
