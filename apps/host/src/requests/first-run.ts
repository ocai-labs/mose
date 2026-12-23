// On a new install the agent asks for its name in the main chat. The host posts it all, with no model turn: a
// greeting, a choice card with three names drawn from a pool and Other (a card of its own, RequestCards.hostCard), and
// once the user picks, "{name} it is." The name goes into SOUL.md (memory/agent-name.ts); main's window keeps the
// prompt it started with, so the model hears the name from a host note on main's next turn and does not greet again.
// - A new install: SOUL.md still has the default name and main has nothing in it. Whether or not it is one, main's meta
//   records that the intro was decided before anything shows, so it never shows twice, not even after a restart.
// - A card still pending at a restart waits again (the same item). The user writing in main instead ends it, and the
//   note on that turn says so: they may be naming the agent in that message (self_set). An unanswered card is fine:
//   the user can rename the agent in the chat any time.
// The texts are English, like the host's other lines in the chat.
import type { ChatItem, InputQuestion, QuestionAnswer, RequestItem } from '@mose/protocol';
import { cleanAgentName, MAX_AGENT_NAME } from '../memory/agent-name.ts';
import type { CardOutcome } from './cards.ts';
import { choiceText } from './choice.ts';

/** The pool the card's three names are drawn from. */
export const FIRST_RUN_NAMES = [
  'Nova',
  'Atlas',
  'Juniper',
  'Milo',
  'Iris',
  'Sage',
  'Felix',
  'Luna',
  'Orion',
  'Wren',
  'Ember',
  'Remy',
  'Quinn',
  'Theo',
  'Ivy',
  'Kai',
  'Arlo',
  'Skye',
  'Hazel',
  'Rio',
];
/** Main's meta key: the intro was decided (shown, or not needed) on this install. */
export const FIRST_RUN_SHOWN = 'first_run_shown';
/** The ids of what the intro posts in main. */
export const FIRST_RUN_IDS = {
  hello: 'first-run-hello',
  card: 'first-run-name',
  named: 'first-run-named',
  tooLong: 'first-run-too-long',
} as const;

export const HELLO = "Hi, I'm your personal agent. I can help take things off your plate.";
export const NAME_QUESTION = 'What would you like to call me? You can always change this later.';

/** Three different names from the pool. */
export function pickNames(random = Math.random): string[] {
  const pool = [...FIRST_RUN_NAMES];
  return Array.from({ length: 3 }, () => pool.splice(Math.floor(random() * pool.length), 1)[0]!);
}

export interface FirstRunHost {
  /** SOUL.md still has the default name and main has nothing in it. */
  isNew(): boolean;
  /** Main's meta: the intro was decided (FIRST_RUN_SHOWN). */
  decided(): boolean;
  markDecided(): void;
  /** An item stored in main. */
  item(id: string): ChatItem | undefined;
  /** Shows and stores an item in main (or its change), with no model turn. */
  post(item: ChatItem): void;
  /** Shows the card in main and waits for it (RequestCards.hostCard); `end` expires it. */
  ask(item: RequestItem, end: AbortSignal): Promise<CardOutcome>;
  /** Writes the name into SOUL.md (and tells pages and the other conversations). */
  rename(name: string): Promise<unknown>;
  /** A line for main's next turn (a host note), replacing an older one about the name. */
  note(text: string): void;
}

const agentMessage = (id: string, text: string): ChatItem => ({
  id,
  kind: 'agent',
  text,
  done: true,
  at: new Date().toISOString(),
});

function nameCard(names: readonly string[]): RequestItem {
  const questions: InputQuestion[] = [
    {
      id: 'name',
      question: NAME_QUESTION,
      multiple: false,
      allowOther: true,
      options: names.map((label, index) => ({ id: `name-${index + 1}`, label })),
    },
  ];
  return {
    id: FIRST_RUN_IDS.card,
    kind: 'request',
    type: 'choice',
    at: new Date().toISOString(),
    where: 'any',
    status: 'pending',
    text: choiceText(questions),
    params: { questions },
  };
}

/** The card's names, as it shows them. */
const namesOf = (card: RequestItem) =>
  ((card.params.questions as InputQuestion[] | undefined)?.[0]?.options ?? []).map(option => option.label);

/** The name the user picked or typed (not yet checked). */
function answered(card: RequestItem, outcome: CardOutcome): string | undefined {
  if (outcome.status !== 'answered') return undefined;
  const answer = (outcome.result.answers as Record<string, QuestionAnswer> | undefined)?.name;
  const options = (card.params.questions as InputQuestion[])[0]!.options;
  const picked = options.find(option => option.id === answer?.selected[0])?.label;
  return picked ?? answer?.other ?? '';
}

export class FirstRun {
  readonly #host: FirstRunHost;
  readonly #random: () => number;
  /** Ends the card that waits (the user wrote in main instead), with the names it offered. */
  #waiting: { end: AbortController; names: string[] } | undefined;

  constructor(host: FirstRunHost, random = Math.random) {
    this.#host = host;
    this.#random = random;
  }

  /** Shows the intro on a new install, or lets the card a restart left pending wait again; resolves once it ends. */
  async start(): Promise<void> {
    const host = this.#host;
    let card: RequestItem;
    if (host.decided()) {
      const left = host.item(FIRST_RUN_IDS.card);
      if (left?.kind !== 'request' || left.status !== 'pending') return;
      card = left;
    } else {
      const isNew = host.isNew();
      host.markDecided();
      if (!isNew) return;
      host.post(agentMessage(FIRST_RUN_IDS.hello, HELLO));
      card = nameCard(pickNames(this.#random));
    }
    const end = new AbortController();
    this.#waiting = { end, names: namesOf(card) };
    let outcome: CardOutcome;
    try {
      outcome = await host.ask(card, end.signal);
    } finally {
      this.#waiting = undefined;
    }
    const given = answered(card, outcome);
    if (given === undefined) return;
    const name = cleanAgentName(given);
    if (!name) {
      host.post(
        agentMessage(
          FIRST_RUN_IDS.tooLong,
          `A name can be up to ${MAX_AGENT_NAME} characters. Tell me another one in the chat.`,
        ),
      );
      host.note(
        `[First run] The host greeted the user in the main chat and asked on a card what to call you; the name they gave was too long, so the host asked them to tell you another one here. When they do, change your name with self_set.`,
      );
      return;
    }
    await host.rename(name);
    host.post(agentMessage(FIRST_RUN_IDS.named, `${name} it is.`));
    host.note(
      `[First run] The host introduced you in the main chat and asked what to call you; the user chose "${name}", which is now your name (SOUL.md). Do not greet the user again or ask for a name.`,
    );
  }

  /**
   * The user wrote in main: a card still waiting ends, and the turn their message starts carries why (called as the
   * message is shown, before its turn takes the host notes).
   */
  userWrote(): void {
    const waiting = this.#waiting;
    if (!waiting || waiting.end.signal.aborted) return;
    this.#host.note(
      `[First run] The host greeted the user in the main chat and asked on a card what to call you (offering ${waiting.names.join(', ')}); they wrote this message instead, so the card ended. If they name you in it, change your name with self_set; otherwise just answer it.`,
    );
    waiting.end.abort();
  }
}
