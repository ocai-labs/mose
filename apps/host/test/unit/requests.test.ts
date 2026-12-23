// Request cards without a real model: a card shows on its turn and the turn waits; the page's answer is checked by the
// type's schema and the type before it settles the card; Stop, a user message, the wait limit, the turn's end and a
// restart expire it; a turn the host started shows none. Through a whole conversation: the turn's pending names the
// card, and the model gets the picks by their labels.
import type { RequestItem } from '@mose/protocol';
import { describe, expect, it } from 'vitest';
import { recoverConversation } from '../../src/chat/recovery.ts';
import { TranscriptStore } from '../../src/chat/transcript.ts';
import { CARD_ENDED, NO_ONE_TO_ASK, RequestCards, RequestRefusal } from '../../src/requests/cards.ts';
import { ASKS_FOR_SECRET, answerChoice, parseQuestions } from '../../src/requests/choice.ts';
import { requestTools } from '../../src/requests/tools.ts';
import type { HostTool, ToolOutcome, TurnScope } from '../../src/tools/host-tool.ts';
import { cardScope } from './helpers/card-scope.ts';
import { harness } from './helpers/harness.ts';
import { promptText, until } from './helpers/scripted-model.ts';

const QUESTIONS = [
  {
    id: 'city',
    question: 'Which city?',
    options: [
      { id: 'sf', label: 'San Francisco' },
      { id: 'la', label: 'Los Angeles' },
    ],
  },
];

const text = (outcome: ToolOutcome) => outcome.content.map(part => (part.type === 'text' ? part.text : '')).join('');
const ask = (tool: HostTool, scope: TurnScope, callId = 'c1') =>
  tool.execute({ type: 'choice', questions: QUESTIONS }, { callId, scope });

describe('a choice card', () => {
  it('shows on its turn, waits, and gives the model the picks by their labels', async () => {
    const cards = new RequestCards({ choice: answerChoice });
    const [tool] = requestTools({ cards });
    const s = cardScope();
    const pending = ask(tool!, s.scope);
    const [card] = s.shown;
    expect(card).toMatchObject({ id: 't1-r-c1', kind: 'request', type: 'choice', status: 'pending', where: 'any' });
    expect(card!.text).toBe('Which city?');
    expect(cards.waiting('main', card!.id)).toBeDefined();
    cards.answer('main', card!.id, { answers: { city: { selected: ['sf'] } } });
    const outcome = await pending;
    expect(outcome.success).toBe(true);
    expect(JSON.parse(text(outcome))).toEqual({ answers: { city: ['San Francisco'] } });
    expect(s.shown.at(-1)).toMatchObject({
      status: 'answered',
      result: { answers: { city: { selected: ['sf'] } } },
      answeredAt: expect.any(String),
    });
    // Answered: a second answer (another page) is refused.
    expect(() => cards.answer('main', card!.id, { answers: { city: { selected: ['la'] } } })).toThrow(CARD_ENDED);
  });

  it('refuses an answer that does not fit, and the card keeps waiting', async () => {
    const cards = new RequestCards({ choice: answerChoice });
    const [tool] = requestTools({ cards });
    const s = cardScope();
    const pending = ask(tool!, s.scope);
    const id = s.shown[0]!.id;
    const refusal = (answer: Record<string, unknown>, conversation = 'main') => {
      try {
        cards.answer(conversation, id, answer);
      } catch (error) {
        expect(error).toBeInstanceOf(RequestRefusal);
        return (error as Error).message;
      }
      throw new Error('not refused');
    };
    expect(refusal({ action: 'save' })).toBe('That answer does not fit the card.');
    expect(refusal({ answers: { city: { selected: ['nope'] } } })).toMatch('no longer available');
    expect(refusal({ answers: { city: { selected: ['sf', 'la'] } } })).toMatch('only one');
    expect(refusal({ answers: {} })).toMatch('every question');
    // Another conversation's page cannot answer it.
    expect(refusal({ answers: { city: { selected: ['sf'] } } }, 'topic-1')).toBe(CARD_ENDED);
    expect(s.shown.at(-1)!.status).toBe('pending');
    cards.answer('main', id, { answers: { city: { selected: ['la'] } } });
    expect((await pending).success).toBe(true);
  });

  it('expires on Stop, on a user message and after the wait limit, and the model is told why', async () => {
    const cards = new RequestCards({ choice: answerChoice }, { waitMs: 20 });
    const [tool] = requestTools({ cards });

    const stopped = cardScope();
    const one = ask(tool!, stopped.scope);
    stopped.stop();
    expect(await one).toMatchObject({ success: false, status: 'cancelled' });
    expect(stopped.shown.at(-1)!.status).toBe('expired');

    const wrote = cardScope();
    const two = ask(tool!, wrote.scope);
    wrote.write();
    const answered = await two;
    expect(answered.success).toBe(false);
    expect(text(answered)).toMatch('the user sent a message instead');
    expect(wrote.shown.at(-1)!.status).toBe('expired');

    const late = cardScope();
    const three = await ask(tool!, late.scope);
    expect(text(three)).toMatch('within an hour');
    expect(late.shown.at(-1)!.status).toBe('expired');
    expect(() => cards.answer('main', late.shown[0]!.id, { answers: { city: { selected: ['sf'] } } })).toThrow(
      CARD_ENDED,
    );
  });

  it('is not shown while a user message waits undelivered: the model reads it first', async () => {
    const cards = new RequestCards({ choice: answerChoice });
    const [tool] = requestTools({ cards });
    const s = cardScope({ held: true });
    const outcome = await ask(tool!, s.scope);
    expect(outcome.success).toBe(false);
    expect(text(outcome)).toMatch('the user sent a message instead');
    expect(s.shown).toEqual([]);
    expect(cards.waiting('main', 't1-r-c1')).toBeUndefined();
  });

  it('is not shown in a turn the host started: nobody is there to answer', async () => {
    const cards = new RequestCards({ choice: answerChoice });
    const [tool] = requestTools({ cards });
    const s = cardScope({ startedBy: 'host' });
    await expect(ask(tool!, s.scope)).rejects.toThrow(NO_ONE_TO_ASK);
    expect(s.shown).toEqual([]);
  });

  it('takes only questions the page can show', () => {
    expect(() => parseQuestions([])).toThrow();
    expect(() => parseQuestions(Array.from({ length: 7 }, (_, i) => ({ ...QUESTIONS[0], id: `q${i}` })))).toThrow();
    expect(() =>
      parseQuestions([{ id: 'a', question: 'Pick', options: [{ id: 'x', label: 'X', image: '/etc/a.png' }] }]),
    ).toThrow('https');
    expect(() =>
      parseQuestions([{ id: 'a', question: 'Pick', options: [{ id: 'x', label: 'X', image: 'http://a.test/a.png' }] }]),
    ).toThrow('https');
    expect(
      parseQuestions([{ id: 'a', question: 'Pick', options: [{ id: 'x', label: 'X', image: '/work/a.png' }] }])[0]!
        .options[0]!.image,
    ).toBe('/work/a.png');
    expect(() => parseQuestions([{ id: 'a', question: 'Say', options: [], allowOther: false }])).toThrow();
    expect(parseQuestions([{ id: 'a', question: 'Say', options: [] }])[0]).toMatchObject({
      allowOther: true,
      multiple: false,
    });
  });

  it('refuses a question that asks the user to type a password, PIN or code into the free answer', () => {
    const one = (question: string, extra: Record<string, unknown> = {}) => [
      { id: 'a', question, options: [{ id: 'x', label: 'Skip' }], ...extra },
    ];
    for (const question of [
      'What is your password?',
      'Please enter your Wi-Fi password',
      "What's the 6-digit verification code?",
      'Type the one-time code from the SMS',
      'Enter your PIN',
      '请输入你的密码',
      '验证码是多少？',
    ])
      expect(() => parseQuestions(one(question)), question).toThrow(ASKS_FOR_SECRET);
    // An option or the header asking counts too.
    expect(() =>
      parseQuestions([
        { id: 'a', question: 'How to sign in?', options: [{ id: 'x', label: 'I will enter my password' }] },
      ]),
    ).toThrow(ASKS_FOR_SECRET);
    for (const question of [
      'Should I reset your password?',
      'Which password manager do you use?',
      'What type of passcode lock does the phone have?',
      'Tell me if you want me to change it',
      'Should I pin the message?',
      'Send me a pin on the map?',
      '要我帮你重置密码吗？',
    ])
      expect(parseQuestions(one(question))[0]!.question, question).toBe(question);
    // Without a free answer nothing typed reaches the model.
    expect(parseQuestions(one('What is your password?', { allowOther: false }))).toHaveLength(1);
  });

  it('offers the sign-in card only where there are browser tools', () => {
    const cards = new RequestCards({ choice: answerChoice });
    const [plain] = requestTools({ cards });
    expect(plain!.description).toContain('choice:');
    expect(plain!.description).not.toContain('credential:');
  });
});

describe('a card in a conversation', () => {
  function setup() {
    const cards = new RequestCards({ choice: answerChoice });
    const h = harness(
      [
        { text: 'Let me ask.', tools: [{ name: 'ui_request', input: { type: 'choice', questions: QUESTIONS } }] },
        { text: 'Got it.' },
      ],
      { tools: requestTools({ cards }) },
    );
    const card = () => h.store.page().items.find((item): item is RequestItem => item.kind === 'request');
    return { cards, h, card };
  }

  it('is the turn’s pending wait until the page answers, then the turn goes on', async () => {
    const { cards, h, card } = setup();
    await h.conversation.send('plan a trip');
    await until(() => card()?.status === 'pending');
    const waiting = h.conversation.turn;
    expect(waiting.pending).toMatchObject({ kind: 'request', type: 'choice', itemId: card()!.id, text: 'Which city?' });
    expect(waiting.activity).toMatchObject({ key: 'awaiting.request' });
    cards.answer('main', card()!.id, { answers: { city: { selected: ['la'] } } });
    await h.conversation.idle();
    expect(card()).toMatchObject({ status: 'answered' });
    expect(h.conversation.turn.pending).toBeUndefined();
    expect(h.conversation.turn.last?.outcome).toBe('completed');
    const toolResult = h.scripted.calls[1]!.prompt.find((message: any) => message.role === 'tool');
    expect(JSON.stringify(toolResult)).toContain('Los Angeles');
  });

  it('expires when the user stops the task, and when they write instead of answering', async () => {
    const stopped = setup();
    await stopped.h.conversation.send('plan a trip');
    await until(() => stopped.card()?.status === 'pending');
    await stopped.h.conversation.interrupt();
    expect(stopped.card()!.status).toBe('expired');
    expect(stopped.h.conversation.turn.pending).toBeUndefined();

    const wrote = setup();
    await wrote.h.conversation.send('plan a trip');
    await until(() => wrote.card()?.status === 'pending');
    await wrote.h.conversation.send('LA, please');
    await wrote.h.conversation.idle();
    expect(wrote.card()!.status).toBe('expired');
    // The model reads the user's message right after the card's end.
    const prompt = wrote.h.scripted.calls[1]!.prompt;
    expect(JSON.stringify(prompt.find((message: any) => message.role === 'tool'))).toContain('sent a message instead');
    expect(
      prompt
        .filter((message: any) => message.role === 'user')
        .map(promptText)
        .join(' '),
    ).toContain('LA, please');
  });

  it('that still waited when the host stopped expires at the restart', () => {
    const db = new TranscriptStore(':memory:');
    const store = db.forConversation('main');
    store.beginTurn('t1');
    const item: RequestItem = {
      id: 't1-r-c1',
      kind: 'request',
      type: 'choice',
      at: new Date().toISOString(),
      where: 'any',
      status: 'pending',
      text: 'Which city?',
      params: { questions: [] },
    };
    store.upsertItem(item);
    store.upsertItem({ ...item, id: 't0-r-c1', status: 'answered', result: { answers: {} } });
    recoverConversation(store);
    expect(store.item('t1-r-c1')).toMatchObject({ status: 'expired' });
    expect(store.item('t0-r-c1')).toMatchObject({ status: 'answered' });
  });
});
