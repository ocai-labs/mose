// The typing dots (turn.ts typingShown) and how the conversation draws them.
import type { ChatItem, TurnState } from '@mose/protocol';
import { describe, expect, it } from 'vitest';
import { composerGate, liveSteps, streamingId, typingShown } from '@/lib/chat/turn.ts';
import { agent, renderMessages, step, turnOf, user } from './helpers.tsx';

type Last = Partial<{ kind: string; done: boolean; phase: string | undefined; empty: boolean }> | null;
const browserWait: TurnState['pending'] = { id: 'p', kind: 'browser', reason: 'captcha', holder: 'agent' };

const cases: [about: string, turn: TurnState | undefined, last: Last, shown: boolean][] = [
  ['No turn (none yet, or the link dropped)', undefined, { kind: 'user' }, false],
  ['Idle: the turn ended', turnOf('idle'), { kind: 'user' }, false],
  ['Stopping', turnOf('stopping'), { kind: 'user' }, false],
  ["Preparing, under the user's message just sent", turnOf('preparing'), { kind: 'user' }, true],
  [
    "Preparing, before the user's message lands: the last reply is the answer",
    turnOf('preparing'),
    { kind: 'agent', done: true, phase: 'final_answer' },
    false,
  ],
  ['A first turn with nothing in it yet', turnOf('preparing'), null, true],
  ["Thinking after the user's message", turnOf('thinking'), { kind: 'user' }, true],
  ['Working in the browser: dots under the card', turnOf('working'), { kind: 'tool' }, true],
  [
    'The browser waits for the user during the turn',
    turnOf('working', { pending: browserWait }),
    { kind: 'tool' },
    false,
  ],
  ['The browser wait outlasts the turn', turnOf('idle', { pending: browserWait }), { kind: 'tool' }, false],
  [
    'Answering, the reply has no words yet: it shows as the dots',
    turnOf('answering'),
    { kind: 'agent', done: false, phase: 'final_answer', empty: true },
    true,
  ],
  [
    'Answering, the reply streams: the dots became its bubble',
    turnOf('answering'),
    { kind: 'agent', done: false, phase: 'final_answer' },
    false,
  ],
  ['A commentary streams', turnOf('answering'), { kind: 'agent', done: false, phase: 'commentary' }, false],
  ['The turn goes on after a commentary', turnOf('thinking'), { kind: 'agent', done: true, phase: 'commentary' }, true],
  [
    'After the final answer, before the turn ends',
    turnOf('thinking'),
    { kind: 'agent', done: true, phase: 'final_answer' },
    false,
  ],
  [
    'A done reply with no phase is the answer',
    turnOf('thinking'),
    { kind: 'agent', done: true, phase: undefined },
    false,
  ],
  [
    'A reply that ended with no words, and the turn goes on',
    turnOf('thinking'),
    { kind: 'agent', done: true, empty: true },
    true,
  ],
  ['A notice mid-turn', turnOf('thinking'), { kind: 'notice' }, true],
];

function itemsOf(last: Last): ChatItem[] {
  if (!last) return [];
  const said = user('u', 'Book a table');
  switch (last.kind) {
    case 'user':
      return [said];
    case 'tool':
      return [said, step('s', 'browser_navigate', { done: false })];
    case 'notice':
      return [said, { id: 'n', kind: 'notice', text: 'The browser restarted' }];
    default:
      return [
        said,
        agent('a', last.empty ? '' : 'Booked.', {
          done: last.done ?? true,
          ...(last.phase ? { phase: last.phase as never } : {}),
        }),
      ];
  }
}

describe('the typing dots show', () => {
  for (const [about, turn, last, shown] of cases)
    it(`${shown ? 'yes' : 'no'}: ${about}`, () => expect(typingShown(turn, itemsOf(last))).toBe(shown));
});

const dots = (html: string) => html.match(/data-slot="typing-dots"/g)?.length ?? 0;

describe('the conversation draws the typing dots', () => {
  const said = user('u', 'Book a table');
  const thinking = turnOf('thinking', { seq: 2, turnId: 't1' });
  const answering = turnOf('answering', { seq: 3, turnId: 't1' });

  it('as one agent bubble under the last message, named for assistive technology', () => {
    const html = renderMessages(thinking, [said]);
    expect(dots(html)).toBe(1);
    expect(html).toContain('role="img" aria-label="Jason is working"');
    expect(html).toContain('rounded-[22px] border-0 px-[15px] py-[11px]');
    expect(html.indexOf('Book a table')).toBeLessThan(html.indexOf('typing-dots'));
    expect(html.match(/animate-typing-dot/g)).toHaveLength(3);
    expect(html).toContain('motion-reduce:animate-typing-pulse');
  });

  it('instead of the empty state', () => {
    const preparing = turnOf('preparing');
    expect(dots(renderMessages(preparing, []))).toBe(1);
    expect(renderMessages(preparing, [])).not.toContain('What would you like to do?');
    expect(renderMessages(undefined, [])).toContain('What would you like to do?');
  });

  it('as the reply until its first words, then the reply in its place', () => {
    const empty = agent('a', '', { done: false, phase: 'final_answer' });
    expect(dots(renderMessages(answering, [said, empty]))).toBe(1);
    expect(dots(renderMessages(answering, [said, { ...empty, text: 'Booked.', done: true } as ChatItem]))).toBe(0);
  });

  it('under steps and commentary while the turn goes on, and not after the answer', () => {
    const working = turnOf('working', { seq: 2 });
    const browsing = step('s', 'browser_navigate', { done: false });
    expect(dots(renderMessages(working, [said, browsing]))).toBe(1);
    expect(dots(renderMessages(thinking, [said, agent('c', 'Checking.', { phase: 'commentary' })]))).toBe(1);
    expect(dots(renderMessages(thinking, [said, agent('f', 'Booked.', { phase: 'final_answer' })]))).toBe(0);
    expect(dots(renderMessages(turnOf('idle'), [said]))).toBe(0);
    expect(dots(renderMessages({ ...working, pending: browserWait }, [said, browsing]))).toBe(0);
  });
});

describe('the turn', () => {
  it('streams its newest unfinished reply while answering', () => {
    const items = [user('u', 'hi'), agent('a1', 'old'), agent('a2', 'new', { done: false })];
    expect(streamingId(turnOf('answering'), items)).toBe('a2');
    expect(streamingId(turnOf('thinking'), items)).toBeUndefined();
  });

  it('keeps the newest browser run live while a step runs, the agent holds the browser, or it waits', () => {
    const running = [step('a', 'browser_click', { done: false })];
    const done = [step('a', 'browser_click')];
    const stopped = [step('a', 'browser_click', { presentation: { status: 'cancelled' } })];
    expect(liveSteps(turnOf('working'), running, true, false)).toBe(true);
    expect(liveSteps(turnOf('working'), running, false, false)).toBe(false);
    expect(liveSteps(turnOf('thinking'), done, true, true)).toBe(true);
    expect(liveSteps(turnOf('thinking'), done, true, false)).toBe(false);
    expect(liveSteps(turnOf('thinking'), stopped, true, true)).toBe(false);
    expect(liveSteps(turnOf('idle'), done, true, true)).toBe(false);
    expect(liveSteps(turnOf('idle', { pending: browserWait }), done, true, false)).toBe(true);
  });

  it('opens the composer and shows Stop as the host says', () => {
    expect(composerGate(undefined)).toEqual({ ready: false, stop: false });
    expect(composerGate(turnOf('idle'))).toEqual({ ready: true, stop: false });
    expect(composerGate(turnOf('working'))).toEqual({ ready: true, stop: true });
    expect(composerGate(turnOf('working', { input: 'none' }))).toEqual({ ready: false, stop: true });
  });
});
