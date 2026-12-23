// Request cards (packages/protocol requests.ts): a chat item that needs the user's own hand. The host owns them: a
// tool opens one in its turn and waits; the page's answer (request.answer) is checked against the type's answer
// schema and then by the type itself, which settles the card; Stop, a new user message, the wait limit or the turn's
// end expire it (a restart expires it in recovery.ts). A reload or a second page sees the same card: it is a stored
// chat item, and the turn's pending names it while it waits.
//
// A turn the host started (a scheduled run, the review) that nobody wrote into shows no card: nobody is there to
// answer it, and a card would hold the conversation until it expired. The host may show a card of its own outside any
// turn (hostCard: the name card on a new install), which holds nothing up and so has no wait limit.
import { type KnownRequestType, REQUEST_TYPES, type RequestItem } from '@mose/protocol';
import { ToolError, type TurnScope } from '../tools/host-tool.ts';

/** A refusal of the page's answer; its message is the page's to show, and the card keeps waiting. */
export class RequestRefusal extends Error {}

/** What the user did with a card, as its type words it. result: the card's display fields (never a secret). */
export type CardAnswer = { status: 'answered'; result: Record<string, unknown> } | { status: 'declined' };

/** Why a card ended unanswered. */
export type ExpiredWhy = 'stopped' | 'userMessage' | 'timeout';

/** How a card ended for the tool that opened it. expired: why it ended unanswered. */
export type CardOutcome = CardAnswer | { status: 'expired'; why: ExpiredWhy };

/**
 * A type's own check of an answer that fit its schema: what the card shows and the tool gets, or a RequestRefusal.
 * It may act on the answer (the sign-in card saves the password in the vault; nothing else sees it).
 */
export type AnswerCheck = (params: Record<string, unknown>, answer: Record<string, unknown>) => CardAnswer;

/** How long a card waits for its answer before it expires. */
export const REQUEST_WAIT_MS = 60 * 60_000;

export const NO_ONE_TO_ASK =
  'Not shown: the host started this turn (a scheduled run or the review), so nobody is here to answer a card. Say in your answer what you need from the user; a scheduled run reports needs_user.';
export const CARD_ENDED = 'This request was already answered or has ended.';

interface Waiting {
  item: RequestItem;
  settle(answer: CardAnswer): void;
}

export class RequestCards {
  readonly #types: Readonly<Record<string, AnswerCheck>>;
  readonly #waitMs: number;
  /** Cards waiting for an answer, by conversation and item id. */
  readonly #waiting = new Map<string, Waiting>();

  constructor(types: Partial<Record<KnownRequestType, AnswerCheck>>, { waitMs = REQUEST_WAIT_MS } = {}) {
    this.#types = types as Record<string, AnswerCheck>;
    this.#waitMs = waitMs;
  }

  /** The card's item id for a tool call of a turn. */
  static itemId(turnId: string, callId: string): string {
    return `${turnId}-r-${callId}`;
  }

  /** Shows the card on the turn and waits until it is answered, declined or expired. */
  open(
    scope: TurnScope,
    callId: string,
    card: { type: KnownRequestType; params: Record<string, unknown>; text: string },
  ): Promise<CardOutcome> {
    const show = scope.cards.request?.bind(scope.cards);
    if (!show || !this.#types[card.type]) throw new ToolError('Cards cannot be shown in this conversation.');
    if (scope.startedBy === 'host') throw new ToolError(NO_ONE_TO_ASK);
    // A user message sent while the model wrote this call is not delivered yet (userSignal is already a fresh one):
    // the card would wait on it unseen, so it ends at once and the model reads the message first.
    if (scope.heldByUserMessage()) return Promise.resolve({ status: 'expired', why: 'userMessage' });
    const item: RequestItem = {
      id: RequestCards.itemId(scope.turnId, callId),
      kind: 'request',
      type: card.type,
      at: new Date().toISOString(),
      where: 'any',
      status: 'pending',
      text: card.text,
      params: card.params,
    };
    const user = scope.userSignal();
    return this.#wait(scope.conversation, item, show, [
      [scope.signal, 'stopped'],
      [user, 'userMessage'],
    ]);
  }

  /**
   * A card the host shows itself, outside any turn (the name card on a new install, first-run.ts): `show` posts it and
   * each change. It waits until it is answered or declined, or `end` aborts (the user wrote in the chat instead: it
   * expires). No wait limit: it holds no turn up. A card still pending after a restart may wait again (the same item).
   */
  hostCard(
    conversation: string,
    item: RequestItem,
    show: (item: RequestItem) => void,
    end: AbortSignal,
  ): Promise<CardOutcome> {
    if (!this.#types[item.type]) throw new Error(`No card type ${item.type}`);
    return this.#wait(conversation, { ...item, status: 'pending' }, show, [[end, 'userMessage']], false);
  }

  /** Shows the card and waits; each signal expires it with its reason, and so does the wait limit (unless off). */
  #wait(
    conversation: string,
    item: RequestItem,
    show: (item: RequestItem) => void,
    ends: [AbortSignal, ExpiredWhy][],
    limit = true,
  ): Promise<CardOutcome> {
    const key = keyOf(conversation, item.id);
    return new Promise<CardOutcome>(resolve => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const listeners = ends.map(([signal, why]) => [signal, () => expire(why)] as const);
      const finish = (outcome: CardOutcome, shown: RequestItem) => {
        if (this.#waiting.get(key)?.item !== item) return;
        this.#waiting.delete(key);
        clearTimeout(timer);
        for (const [signal, listener] of listeners) signal.removeEventListener('abort', listener);
        show(shown);
        resolve(outcome);
      };
      const expire = (why: ExpiredWhy) => finish({ status: 'expired', why }, { ...item, status: 'expired' });
      show(item);
      this.#waiting.set(key, {
        item,
        settle: answer =>
          finish(answer, {
            ...item,
            status: answer.status,
            ...(answer.status === 'answered' ? { result: answer.result } : {}),
            answeredAt: new Date().toISOString(),
          }),
      });
      for (const [signal, listener] of listeners) signal.addEventListener('abort', listener, { once: true });
      if (limit) {
        timer = setTimeout(() => expire('timeout'), this.#waitMs);
        timer.unref?.();
      }
      const ended = listeners.find(([signal]) => signal.aborted);
      if (ended) ended[1]();
    });
  }

  /**
   * The page's answer to a waiting card: checked against its type's answer schema, then by the type (which may act on
   * it); the card then shows the result and its tool continues. Throws RequestRefusal (the card keeps waiting).
   */
  answer(conversation: string, itemId: string, answer: Record<string, unknown>): void {
    const waiting = this.#waiting.get(keyOf(conversation, itemId));
    if (!waiting) throw new RequestRefusal(CARD_ENDED);
    const { type, params } = waiting.item;
    const parsed = REQUEST_TYPES[type as KnownRequestType]?.answer.safeParse(answer);
    if (!parsed?.success) throw new RequestRefusal('That answer does not fit the card.');
    waiting.settle(this.#types[type]!(params, parsed.data as Record<string, unknown>));
  }

  /** The card waiting in this conversation with this id, if any. */
  waiting(conversation: string, itemId: string): RequestItem | undefined {
    return this.#waiting.get(keyOf(conversation, itemId))?.item;
  }
}

const keyOf = (conversation: string, itemId: string) => `${conversation}\n${itemId}`;

/** What the model reads when a card ended unanswered. */
export function expiredText(why: ExpiredWhy): string {
  if (why === 'userMessage')
    return 'The card ended unanswered: the user sent a message instead. Read it and continue from there; do not show the same card again unless they ask.';
  if (why === 'timeout')
    return 'The card ended unanswered: nobody answered it within an hour. Continue without the answer, or tell the user what you still need.';
  return 'The card ended unanswered: the user stopped the task.';
}
