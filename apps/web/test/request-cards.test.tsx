// Request cards in the chat (the choice card, the Secure Store sign-in card, a type this page does not know), their
// answers over the connection, a turn waiting on one, and Activity's entry detail.
import { type ActivityDetail, type ActivityEntry, type ChatItem, MAIN, type RequestItem } from '@mose/protocol';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ActivityList, ActivityRow } from '@/components/agent-panel/activity.tsx';
import { CredentialCard, CredentialDialogForm } from '@/components/credential-card.tsx';
import { MessageActions } from '@/components/message-actions.tsx';
import { QuestionCard } from '@/components/question-card.tsx';
import { TaskDetail } from '@/components/task-dialog.tsx';
import { Dialog } from '@/components/ui/dialog';
import { entryStatus, taskLines } from '@/lib/chat/activity-detail.ts';
import { messageSeparators } from '@/lib/chat/message-time.ts';
import { chatEntries } from '@/lib/chat/stream.ts';
import { typingShown } from '@/lib/chat/turn.ts';
import { AppContext } from '@/lib/connection/context.ts';
import { isUnavailable } from '@/lib/connection/domain.ts';
import { Session } from '@/lib/connection/session.ts';
import {
  type CredentialItem,
  canSaveCredential,
  choiceCard,
  credentialAnswer,
  credentialCard,
  credentialCardText,
  optionImageSrc,
  type QuestionItem,
} from '@/lib/requests.ts';
import { type FakeSocket, fakeTransport, renderMessages, settle, topicOf, turnOf, user } from './helpers.tsx';

// Fictional data only.
const card = (extra: Partial<CredentialItem> = {}): CredentialItem => ({
  id: 'c-1',
  at: '2026-12-01T10:00:00.000Z',
  site: 'example.com',
  status: 'pending',
  ...extra,
});
const request = (extra: Partial<RequestItem> = {}): RequestItem => ({
  id: 'r-1',
  kind: 'request',
  type: 'credential',
  at: '2026-12-01T10:00:00.000Z',
  where: 'any',
  status: 'answered',
  text: 'Sign in to example.com',
  params: { site: 'example.com' },
  ...extra,
});
const options = [
  { id: 'sac', label: 'Sacramento' },
  { id: 'sf', label: 'San Francisco', description: 'Foggy' },
];
const question = (id: string, extra: Partial<QuestionItem['questions'][number]> = {}) => ({
  id,
  question: `Question ${id}?`,
  multiple: false,
  allowOther: false,
  options,
  ...extra,
});
const choice = (extra: Partial<QuestionItem> = {}): QuestionItem => ({
  id: 'q-1',
  at: '2026-12-01T10:00:00.000Z',
  questions: [question('city')],
  status: 'pending',
  ...extra,
});

async function openSession() {
  const { transport, sockets } = fakeTransport({ retryMs: 5 });
  const session = new Session(transport);
  session.start();
  await settle();
  const socket = sockets[0]!;
  socket.open();
  return { session, socket };
}
const last = (socket: FakeSocket) => socket.sent.at(-1) as { t: string; requestId: string; answer?: object };

/** A node as the page draws it: online by default, or offline, or with request cards not built by the host. */
function render(node: ReactNode, { online = true, unavailable = false } = {}) {
  const session = new Session(fakeTransport().transport);
  session.store.set(state => ({
    ...state,
    link: online ? 'open' : 'connecting',
    unavailable: unavailable ? { requests: true } : {},
  }));
  return renderToStaticMarkup(<AppContext value={{ session }}>{node}</AppContext>);
}
/** The card's own button (the one after its line), with its attributes and words. */
const cardButton = (html: string) => html.match(/<button[^>]*>[^<]*<\/button>/)?.[0] ?? '';

describe('answering a card over the connection', () => {
  it('sends request.answer for each sign-in action, the password in one message only, and settles on answered', async () => {
    const { session, socket } = await openSession();
    for (const answer of [
      credentialAnswer('save', 'alice', 'secret'),
      credentialAnswer('self'),
      credentialAnswer('decline'),
    ]) {
      const sent = session.domains.requests.answerCredential('th-1', 'c-1', answer);
      const asked = last(socket);
      expect(asked).toEqual({
        t: 'request.answer',
        conversation: 'th-1',
        itemId: 'c-1',
        answer,
        requestId: expect.any(String),
      });
      socket.receive({ t: 'request.answered', requestId: asked.requestId, itemId: 'c-1' });
      await expect(sent).resolves.toBeUndefined();
    }
    expect(socket.sent.filter(message => 'password' in ((message as { answer?: object }).answer ?? {}))).toHaveLength(
      1,
    );
  });

  it("sends a choice's answers, with no conversation for main", async () => {
    const { session, socket } = await openSession();
    const answers = { city: { selected: ['sf'] } };
    const sent = session.domains.requests.answerChoice(MAIN, 'q-1', answers);
    expect(last(socket)).toEqual({
      t: 'request.answer',
      itemId: 'q-1',
      answer: { answers },
      requestId: expect.any(String),
    });
    socket.receive({ t: 'request.answered', requestId: last(socket).requestId, itemId: 'q-1' });
    await sent;
  });

  it("rejects with the host's message, which the dialog shows in place: no failure toast", async () => {
    const { session, socket } = await openSession();
    const sent = session.domains.requests.answerCredential(MAIN, 'c-1', credentialAnswer('save', 'alice', 'secret'));
    socket.receive({ t: 'error', code: 'input', message: 'No vault', requestId: last(socket).requestId });
    await expect(sent).rejects.toThrow('No vault');
    expect(session.store.get().failure).toBeNull();
  });

  it('marks request cards not connected when the host has not built them, with no toast', async () => {
    const { session, socket } = await openSession();
    const sent = session.domains.requests.answerChoice(MAIN, 'q-1', { city: { selected: ['sf'] } });
    socket.receive({ t: 'error', code: 'unavailable', message: 'x', requestId: last(socket).requestId });
    expect(isUnavailable(await sent.catch((error: unknown) => error))).toBe(true);
    expect(session.store.get().unavailable).toEqual({ requests: true });
    expect(session.store.get().failure).toBeNull();
  });
});

describe('the sign-in card answer', () => {
  it('saves with the username trimmed and the password as typed; self and decline carry nothing else', () => {
    expect(credentialAnswer('save', ' alice ', ' p4ss word ')).toEqual({
      action: 'save',
      username: 'alice',
      password: ' p4ss word ',
    });
    expect(credentialAnswer('self', 'alice', 'secret')).toEqual({ action: 'self' });
    expect(credentialAnswer('decline', 'alice', 'secret')).toEqual({ action: 'decline' });
  });
  it('can save only with both a username and a password', () => {
    expect(canSaveCredential('', '')).toBe(false);
    expect(canSaveCredential('alice', '')).toBe(false);
    expect(canSaveCredential('  ', 'secret')).toBe(false);
    expect(canSaveCredential('', 'secret')).toBe(false);
    expect(canSaveCredential('alice', 'secret')).toBe(true);
  });
});

describe('the Secure Store card', () => {
  it('asks with a tile, the site and one button that opens the dialog; no form in the chat', () => {
    const html = render(<CredentialCard item={card()} conversation={MAIN} />);
    expect(html).toContain('Secure Store');
    expect(html).toContain('Sign in to example.com');
    expect(html).not.toContain('<input');
    expect(html).not.toContain('<form');
    const button = cardButton(html);
    expect(button).toContain('Enter login details');
    expect(button).not.toContain('disabled=""');
    expect(html).not.toContain('Not connected yet');
  });
  it('asks for a new password when it updates a saved login', () => {
    const html = render(
      <CredentialCard item={card({ credentialId: 'cred_1', username: 'alice' })} conversation={MAIN} />,
    );
    expect(html).toContain('Update the password for example.com');
    expect(cardButton(html)).toContain('Enter login details');
  });
  it('waits while offline: the button is disabled', () => {
    const html = render(<CredentialCard item={card()} conversation={MAIN} />, { online: false });
    expect(cardButton(html)).toMatch(/disabled=""[^>]*>Enter login details/);
  });
  it('says it is not connected yet when the host has not built request cards', () => {
    const html = render(<CredentialCard item={card()} conversation={MAIN} />, { unavailable: true });
    expect(html).toContain('Not connected yet');
    expect(
      render(<CredentialCard item={card({ status: 'saved' })} conversation={MAIN} />, { unavailable: true }),
    ).not.toContain('Not connected yet');
  });
  it('keeps a disabled record of the answer, with a green check once saved', () => {
    const state = (extra: Partial<CredentialItem>) => {
      const html = render(<CredentialCard item={card(extra)} conversation={MAIN} />);
      const { line, button } = credentialCardText(card(extra));
      expect(html).toContain(line.replace("'", '&#x27;'));
      expect(cardButton(html)).toMatch(new RegExp(`disabled=""[^>]*>${button}<`));
      expect(html).not.toContain('<input');
      return { line, button, html };
    };
    const saved = state({ status: 'saved', username: 'alice' });
    expect(saved).toMatchObject({ line: 'Login details saved', button: 'Signed in' });
    expect(saved.html).toContain('text-success');
    expect(saved.html).not.toContain('alice');
    expect(state({ status: 'self' })).toMatchObject({
      line: "You're signing in yourself",
      button: 'Signing in on the desktop',
    });
    expect(state({ status: 'declined' })).toMatchObject({ line: 'Not saved', button: 'Skipped' });
    const expired = state({ status: 'expired' });
    expect(expired).toMatchObject({ line: 'Request ended', button: 'Ended' });
    expect(expired.html).not.toContain('text-success');
  });
  it('asks in its dialog for the username and password, with Save disabled until both are filled', () => {
    const html = render(
      <Dialog open>
        <CredentialDialogForm item={card()} conversation={MAIN} busy={null} onBusy={() => {}} onDone={() => {}} />
      </Dialog>,
    );
    expect(html).toContain('Sign in to example.com');
    expect(html).toMatch(/<input[^>]*autoComplete="off"[^>]*value=""/);
    expect(html).toMatch(/<input[^>]*type="password"[^>]*autoComplete="new-password"/);
    expect(html).toContain('aria-label="Show password"');
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled=""[^>]*>Save</);
    expect(html).toContain('Not now');
    expect(html).toContain('I&#x27;ll sign in myself');
  });
  it('prefills the username of a saved login to update, and asks for a new password', () => {
    const html = render(
      <Dialog open>
        <CredentialDialogForm
          item={card({ credentialId: 'cred_1', username: 'alice' })}
          conversation={MAIN}
          busy={null}
          onBusy={() => {}}
          onDone={() => {}}
        />
      </Dialog>,
    );
    expect(html).toContain('Update the password for example.com');
    expect(html).toMatch(/<input[^>]*value="alice"/);
    expect(html).toContain('New password');
    // Still disabled: the password is never prefilled.
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled=""/);
  });
  it("waits while the card's answer is on its way, opened again or not", () => {
    const html = render(
      <Dialog open>
        <CredentialDialogForm item={card()} conversation={MAIN} busy="decline" onBusy={() => {}} onDone={() => {}} />
      </Dialog>,
    );
    for (const words of ['Not now', 'I&#x27;ll sign in myself', 'Save'])
      expect(html).toMatch(new RegExp(`<button[^>]*disabled=""[^>]*>(<svg.*?</svg>)?${words}<`));
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*><svg[^>]*Loading/);
    expect(html).toMatch(/<input[^>]*disabled=""/);
  });
  it('shows in the conversation', () => {
    const item = request({ status: 'pending', params: { site: 'example.com', username: 'alice' } });
    expect(credentialCard(item)).toEqual(card({ id: 'r-1', username: 'alice' }));
    expect(chatEntries([item])).toEqual([{ type: 'message', item }]);
    const html = renderMessages(turnOf('working'), [item]);
    expect(html).toContain('Secure Store');
    expect(html).toContain('Sign in to example.com');
  });
});

describe('reading a card', () => {
  it('reads a sign-in card by what the user did', () => {
    expect(
      credentialCard(request({ result: { action: 'save', username: 'al', credentialId: 'cred_1' } })),
    ).toMatchObject({ status: 'saved', username: 'al', credentialId: 'cred_1' });
    expect(credentialCard(request({ result: { action: 'self' } }))).toMatchObject({ status: 'self' });
    expect(credentialCard(request({ status: 'declined' }))).toMatchObject({ status: 'declined' });
    expect(credentialCard(request({ params: { site: 5 } }))).toBeUndefined();
  });
  it('reads a choice card with its answers; a declined one has ended, an empty or broken one is not read', () => {
    const params = { questions: [question('city')] };
    const answers = { city: { selected: ['sf'] } };
    expect(choiceCard(request({ type: 'choice', params, result: { answers } }))).toEqual(
      choice({ id: 'r-1', status: 'answered', answers }),
    );
    expect(choiceCard(request({ type: 'choice', params, status: 'declined' }))?.status).toBe('expired');
    expect(choiceCard(request({ type: 'choice', params: { questions: [] } }))).toBeUndefined();
    expect(choiceCard(request({ type: 'choice', params: { questions: 'city?' } }))).toBeUndefined();
    expect(choiceCard(request())).toBeUndefined();
  });
  it("shows the host's line for a type this page does not know", () => {
    const item = request({ type: 'permission', status: 'pending', text: 'Allow location on your phone', params: {} });
    expect(renderMessages(turnOf('idle'), [item])).toContain('Allow location on your phone');
  });
  it('shows web and inline option pictures only', () => {
    expect(optionImageSrc('https://a.test/x.png')).toBe('https://a.test/x.png');
    expect(optionImageSrc('data:image/png;base64,AAAA')).toBe('data:image/png;base64,AAAA');
    expect(optionImageSrc('data:image/svg+xml;base64,AAAA')).toBe('data:image/svg+xml;base64,AAAA');
    expect(optionImageSrc('http://a.test/x.png')).toBeUndefined();
    expect(optionImageSrc('notes/room.png')).toBeUndefined();
    expect(optionImageSrc('/work/uploads/cat.png')).toBe('/api/work/file?path=%2Fwork%2Fuploads%2Fcat.png');
    expect(optionImageSrc('/work/../etc/passwd')).toBeUndefined();
    expect(optionImageSrc('javascript:alert(1)')).toBeUndefined();
  });
});

describe('the choice card', () => {
  it('sends a single pick at once: no Confirm', () => {
    const html = render(<QuestionCard item={choice()} conversation={MAIN} />);
    expect(html).toContain('Question city?');
    expect(html).toContain('Sacramento');
    expect(html).toContain('Foggy');
    expect(html).not.toContain('Confirm choice');
    expect(html).not.toContain('Question 1 of');
  });
  it('asks several questions one at a time, Confirm disabled until each has an answer', () => {
    const item = choice({
      questions: [
        question('days', { multiple: true, allowOther: true }),
        question('notes', { options: [], allowOther: true }),
      ],
    });
    const html = render(<QuestionCard item={item} conversation={MAIN} />);
    expect(html).toContain('Question 1 of 2');
    expect(html).toContain('You can choose more than one');
    expect(html).toContain('Other');
    expect(html).toContain('Write your thoughts');
    // The free answer goes to the agent as typed: the card says so.
    expect(html).toContain('The agent reads what you write here. Never enter a password or code.');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Confirm choice</);
  });
  it('keeps the recorded answers once answered, and says it was sent', () => {
    const html = render(
      <QuestionCard
        item={choice({ status: 'answered', answers: { city: { selected: ['sf'] } } })}
        conversation={MAIN}
      />,
    );
    expect(html).toContain('Choice submitted');
    expect(html).not.toContain('Confirm choice');
    expect(html).not.toContain('This choice has closed');
    expect(render(<QuestionCard item={choice({ status: 'expired' })} conversation={MAIN} />)).toContain(
      'This choice has closed; you can still answer in the conversation.',
    );
  });
  it('waits while offline, and says it is not connected yet when the host has not built it', () => {
    const offline = render(<QuestionCard item={choice()} conversation={MAIN} />, { online: false });
    expect(offline.match(/<input[^>]*disabled=""/g)?.length).toBe(2);
    const html = render(<QuestionCard item={choice()} conversation={MAIN} />, { unavailable: true });
    expect(html).toContain('Not connected yet');
    expect(html).not.toMatch(/<input[^>]*disabled=""/);
  });
  it('shows option pictures, and a placeholder for one it cannot show', () => {
    const pictured = [
      { id: 'a', label: 'Garden', image: 'data:image/png;base64,AAAA' },
      { id: 'b', label: 'City', image: 'rooms/city.png' },
    ];
    const html = render(
      <QuestionCard item={choice({ questions: [question('room', { options: pictured })] })} conversation={MAIN} />,
    );
    expect(html).toContain('src="data:image/png;base64,AAAA"');
    expect(html).toContain('aria-label="Zoom in: Garden"');
    expect(html).toContain('Image unavailable');
  });
});

describe('a turn waiting on a card', () => {
  const item = request({
    type: 'choice',
    status: 'pending',
    params: { questions: [question('city')] },
    at: '2026-12-01T12:00:00Z',
  });
  it('shows no typing dots while the card waits, and shows them again once it is answered', () => {
    const pending = { id: 'p', kind: 'request' as const, type: 'choice', itemId: 'r-1' };
    const items: ChatItem[] = [user('u1', 'Check the weather'), item];
    expect(typingShown(turnOf('working', { pending }), items)).toBe(false);
    const answered: ChatItem[] = [items[0]!, { ...item, status: 'answered' }];
    expect(typingShown(turnOf('working'), answered)).toBe(true);
  });
  it('puts a time line before a card after a long gap', () => {
    const separators = messageSeparators([user('u1', 'Hi'), item], 'UTC');
    expect(separators.get('r-1')).toBe('2026-12-01T12:00:00Z');
  });
});

const entry = (change: Partial<ActivityEntry> = {}): ActivityEntry => ({
  id: 'a1',
  conversation: 'topic-1',
  kind: 'turn',
  title: 'Plan the Kyoto trip',
  summary: 'Found three ryokan.',
  at: '2026-12-07T08:00:00Z',
  status: 'done',
  kept: true,
  ...change,
});
const steps: ActivityDetail['steps'] = [
  { id: 's1', tool: 'browser_navigate', done: true, success: true, presentation: { url: 'https://www.gion.test/a' } },
  { id: 's2', tool: 'browser_read_page', done: true, success: true, presentation: { url: 'https://gion.test/b' } },
  { id: 's3', tool: 'browser_navigate', done: true, success: false, presentation: { url: 'https://ryokan.test/' } },
  { id: 's4', tool: 'memory_search', done: true, success: true, presentation: { title: 'Search memory' } },
];

describe("an Activity entry's detail", () => {
  it('tells the steps as lines, folding a look at the same site into the line before', () => {
    const lines = taskLines({ steps });
    expect(lines.map(line => [line.text, line.steps.length, line.status])).toEqual([
      ['Open page · gion.test', 2, 'ok'],
      ['Open page · ryokan.test', 1, 'failed'],
      ['Search memory', 1, 'ok'],
    ]);
    expect(taskLines({})).toEqual([]);
  });
  it("tells the host's note by its lines, steps it does not cover still listed, a line's status by its ok", () => {
    const noted: ActivityDetail['lines'] = [
      { ids: ['s1', 's3'], text: 'Looked at two ryokan sites', ok: true },
      { ids: ['s4'], text: 'Memory had nothing on Kyoto', ok: false },
    ];
    const lines = taskLines({ steps, lines: noted });
    expect(lines.map(line => [line.text, line.steps.map(step => step.id), line.status])).toEqual([
      ['Looked at two ryokan sites', ['s1', 's3'], 'ok'],
      ['Read page · gion.test', ['s2'], 'ok'],
      ['Memory had nothing on Kyoto', ['s4'], 'failed'],
    ]);
    const running = taskLines({ steps: [{ ...steps![0]!, done: false }], lines: noted });
    expect(running.map(line => line.status)).toEqual(['running']);
  });
  it('ends running while a step runs, not completed when it failed, else done', () => {
    expect(entryStatus(entry(), { steps: [{ id: 's', tool: 'x', done: false }] })).toBe('running');
    expect(entryStatus(entry({ status: 'failed' }), {})).toBe('failed');
    expect(entryStatus(entry({ status: 'interrupted' }), undefined)).toBe('failed');
    expect(entryStatus(entry({ status: 'needs_user' }), {})).toBe('ok');
  });
  it('shows the status, the title over the request, the timeline and the answer, with the way to its chat', () => {
    const detail: ActivityDetail = { steps, request: 'Find a ryokan near Gion', reply: 'Three fit: **Gion Hanami**.' };
    const html = render(
      <Dialog open>
        <TaskDetail entry={entry()} detail={detail} onOpen={() => {}} />
      </Dialog>,
    );
    expect(html).toContain('Plan the Kyoto trip');
    expect(html).toMatch(/<p[^>]*class="[^"]*line-clamp-1[^"]*"[^>]*>Find a ryokan near Gion</);
    expect(html).toContain('aria-label="Task timeline"');
    for (const text of ['Start', 'Open page · gion.test', 'Open page · ryokan.test', 'Search memory', 'Done'])
      expect(html).toContain(`${text}</span>`);
    expect(html).toContain('Overview');
    expect(html).toContain('data-streamdown="strong">Gion Hanami</span>');
    expect(html).toContain('Open its side chat');
    expect(html).not.toContain('Loading…');
  });
  it('says Loading… on the timeline while the detail comes, the summary meanwhile', () => {
    const html = render(
      <Dialog open>
        <TaskDetail entry={entry()} detail={undefined} />
      </Dialog>,
    );
    for (const text of ['Start', 'Loading…', 'Done']) expect(html).toContain(`${text}</span>`);
    expect(html).toContain('Found three ryokan.');
    expect(html).not.toContain('Open page');
  });
  it('without steps or a reply (or with no detail to be had), tells the summary; without its chat, offers none', () => {
    const html = render(
      <Dialog open>
        <TaskDetail entry={entry({ conversation: MAIN, status: 'needs_user' })} detail={{}} />
      </Dialog>,
    );
    expect(html).not.toContain('Loading…');
    expect(html).toContain('Found three ryokan.');
    expect(html).toContain('Needs you');
    expect(html).toMatch(/class="[^"]*sr-only[^"]*"[^>]*>Needs you · Found three ryokan.</);
    expect(html).not.toContain('Open main chat');
  });
  it("opens from every Activity row, a deleted topic's included", () => {
    const detail = vi.fn();
    const tree = ActivityList({
      entries: [entry(), entry({ id: 'gone', conversation: 'topic-deleted' })],
      topics: [topicOf('topic-1')],
      onOpen: () => {},
      onDetail: detail,
      zone: 'UTC',
      now: Date.parse('2026-12-07T12:00:00Z'),
    });
    const rows = [...elements(tree)].filter(element => element.type === ActivityRow);
    for (const row of rows) (row.props.onOpen as () => void)();
    expect(detail.mock.calls).toEqual([['a1'], ['gone']]);
  });
});

describe('message actions', () => {
  it('offers Reply and More beside the bubble, with no copy, reaction or time button of its own', () => {
    const html = renderToStaticMarkup(
      <MessageActions side="agent" text="Hello" at="2026-10-27T09:00:00Z" onReply={() => {}}>
        <div>Hello</div>
      </MessageActions>,
    );
    expect(html).toContain('aria-label="Reply"');
    expect(html).toContain('aria-label="More"');
    expect(html).not.toContain('Copy');
    expect(html).not.toMatch(/emoji|reaction/i);
    // The time is only inside the closed menu, never a control on the bubble.
    expect(html).not.toContain('<time');
  });
});

type Element = ReactElement<Record<string, unknown>>;

/** Every element in a tree as written (nothing rendered), looking inside props. */
function* elements(node: unknown): Generator<Element> {
  if (Array.isArray(node)) {
    for (const child of node) yield* elements(child);
    return;
  }
  if (!isValidElement(node)) return;
  const element = node as Element;
  yield element;
  for (const value of Object.values(element.props)) if (value && typeof value === 'object') yield* elements(value);
}
