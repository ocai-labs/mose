// Request cards on the dev mock host (mock-domains.ts): a few chat messages make the agent post a card and wait for
// the user's answer (the turn's pending is the card; the status line says it waits), then answer with what was picked.
//   choice          one question, one pick: the card sends on the first pick
//   questions       three questions: several picks with Other, pictures, and a free answer only
//   signin          a sign-in card for a site (Secure Store); `signin update` asks for a new password of a saved one
//   card            a card of a type this page does not know: it shows the host's line
// Stop while a card waits ends it (expired). Like the host, nothing here keeps or logs a password. Dev only.
import { randomUUID } from 'node:crypto';
import {
  type ChoiceResult,
  type CredentialAnswer,
  type InputQuestion,
  MAIN,
  REQUEST_TYPES,
  type RequestItem,
} from '@mose/protocol';
import { conversations, idle, put, setTurn, sleep, streamAnswer, touch } from './mock-chat.ts';
import type { MockDomain } from './mock-domains.ts';

/** A small picture for an option, inline. */
const picture = (label: string, color: string) =>
  `data:image/svg+xml;base64,${Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="240"><rect width="320" height="240" fill="${color}"/><text x="24" y="130" font-family="sans-serif" font-size="28" fill="#fff">${label}</text></svg>`,
  ).toString('base64')}`;

const question = (id: string, text: string, extra: Partial<InputQuestion> = {}): InputQuestion => ({
  id,
  question: text,
  multiple: false,
  allowOther: false,
  options: [],
  ...extra,
});

/** What each command posts: the card's type, the host's line for it, and its params. */
const CARDS: Record<string, { type: string; text: string; params: Record<string, unknown> }> = {
  choice: {
    type: 'choice',
    text: 'Which city should I check the weather for?',
    params: {
      questions: [
        question('city', 'Which city should I check the weather for?', {
          options: [
            { id: 'sac', label: 'Sacramento' },
            { id: 'sf', label: 'San Francisco', description: 'Foggy most mornings' },
            { id: 'la', label: 'Los Angeles' },
          ],
        }),
      ],
    },
  },
  questions: {
    type: 'choice',
    text: 'A few questions about the trip',
    params: {
      questions: [
        question('days', 'Which days work for you?', {
          multiple: true,
          allowOther: true,
          options: [
            { id: 'fri', label: 'Friday' },
            { id: 'sat', label: 'Saturday' },
            { id: 'sun', label: 'Sunday' },
          ],
        }),
        question('room', 'Which room do you like?', {
          header: 'Room',
          options: [
            { id: 'garden', label: 'Garden view', image: picture('Garden', '#4c7a4c') },
            { id: 'city', label: 'City view', image: picture('City', '#4c5c7a') },
            { id: 'plain', label: 'No preference' },
          ],
        }),
        question('notes', 'Anything else I should know?', { allowOther: true }),
      ],
    },
  },
  signin: {
    type: 'credential',
    text: 'Sign in to example.com',
    params: { site: 'example.com' },
  },
  'signin update': {
    type: 'credential',
    text: 'Update the password for example.com',
    params: { site: 'example.com', username: 'alice@example.com', credentialId: 'cred-mock-1' },
  },
  card: {
    type: 'permission',
    text: 'Allow location on your phone',
    params: {},
  },
};

/** The cards waiting for an answer, by item id. */
const waiting = new Map<string, { conversation: string; item: RequestItem; answered(item: RequestItem): void }>();

/** The card's new state for an answer the type's schema accepted. */
function answeredItem(item: RequestItem, answer: Record<string, unknown>): RequestItem {
  const answeredAt = new Date().toISOString();
  if (item.type === 'choice')
    return { ...item, status: 'answered', result: { answers: (answer as ChoiceResult).answers }, answeredAt };
  const { action, username } = answer as CredentialAnswer;
  if (action === 'decline') return { ...item, status: 'declined', answeredAt };
  const credentialId = (item.params.credentialId as string | undefined) ?? `cred-${randomUUID().slice(0, 8)}`;
  return {
    ...item,
    status: 'answered',
    result: action === 'save' ? { action, ...(username ? { username } : {}), credentialId } : { action },
    answeredAt,
  };
}

/** What the agent says once the card is answered. */
function replyTo(item: RequestItem): string {
  if (item.status === 'pending') return 'That card is for your phone; open the app there to answer it.';
  if (item.status === 'declined') return 'Okay, I will not sign in. Tell me if you change your mind.';
  if (item.type === 'credential')
    return item.result?.action === 'save'
      ? `Saved. I signed in to **${String(item.params.site)}** with it.`
      : 'Okay: sign in yourself on the desktop, and tell me when you are done.';
  const answers = (item.result?.answers ?? {}) as ChoiceResult['answers'];
  const questions = (item.params.questions ?? []) as InputQuestion[];
  const lines = questions.map(entry => {
    const answer = answers[entry.id];
    const picked = entry.options.filter(option => answer?.selected.includes(option.id)).map(option => option.label);
    const words = [...picked, ...(answer?.other?.trim() ? [`“${answer.other.trim()}”`] : [])];
    return `- ${entry.question} **${words.join(', ') || '—'}**`;
  });
  return `Got it:\n\n${lines.join('\n')}`;
}

/** The card once answered; undefined when Stop ended the turn first (the card has then expired). */
async function answerOf(id: string, item: RequestItem, run: { cancelled: boolean }) {
  const answered = new Promise<RequestItem>(resolve =>
    waiting.set(item.id, { conversation: id, item, answered: resolve }),
  );
  while (!run.cancelled && waiting.has(item.id)) await sleep(300);
  if (!run.cancelled) return answered;
  waiting.delete(item.id);
  put(id, { ...item, status: 'expired' });
}

/** A turn that posts the command's card and waits for its answer (a type this page does not know does not wait). */
function cardTurn(command: string) {
  const card = CARDS[command]!;
  return async (id: string) => {
    const conversation = conversations.get(id);
    if (!conversation) return;
    const run = { cancelled: false };
    conversation.running = run;
    const turnId = randomUUID();
    const live = (extra: Partial<Parameters<typeof setTurn>[1]> = {}) =>
      setTurn(id, {
        turnId,
        phase: 'thinking',
        canInterrupt: true,
        input: 'send',
        activity: { key: 'thinking', text: 'Thinking…' },
        ...extra,
      });
    live();
    await sleep(700);
    let item: RequestItem = {
      id: `${turnId}-card`,
      kind: 'request',
      type: card.type,
      at: new Date().toISOString(),
      where: 'any',
      status: 'pending',
      text: card.text,
      params: card.params,
    };
    put(id, item);
    if (card.type in REQUEST_TYPES) {
      live({
        phase: 'working',
        activity: { key: 'awaiting.request', text: 'Waiting for your answer' },
        pending: { id: `${item.id}-wait`, kind: 'request', type: item.type, itemId: item.id },
      });
      const answered = await answerOf(id, item, run);
      if (!answered) return;
      item = answered;
    }
    live({ phase: 'answering', activity: { key: 'answering', text: 'Writing…' } });
    await streamAnswer(id, turnId, run, replyTo(item));
    if (conversation.running === run) conversation.running = undefined;
    setTurn(id, idle(run.cancelled ? 'interrupted' : 'completed'));
    if (!run.cancelled) touch(id, { unread: true });
  };
}

export const requests: MockDomain = {
  handlers: {
    'request.answer'(client, message) {
      const conversation = message.conversation ?? MAIN;
      const entry = waiting.get(message.itemId);
      const refuse = (text: string) =>
        client.send({ t: 'error', code: 'input', message: text, requestId: message.requestId });
      if (!entry || entry.conversation !== conversation) return refuse('This card is no longer waiting.');
      const schema = REQUEST_TYPES[entry.item.type as keyof typeof REQUEST_TYPES]?.answer;
      if (!schema?.safeParse(message.answer).success) return refuse('That answer does not fit the card.');
      const item = answeredItem(entry.item, message.answer);
      waiting.delete(message.itemId);
      client.send({ t: 'request.answered', requestId: message.requestId, itemId: item.id });
      put(conversation, item);
      entry.answered(item);
    },
  },
  turn(text) {
    const command = text.trim().toLowerCase();
    return command in CARDS ? cardTurn(command) : undefined;
  },
};
