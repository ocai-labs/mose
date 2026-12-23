// Request cards' slice of the page's state and their request: the user's answer to a card. The card itself is a chat
// item (kind 'request'), kept with its conversation like any other.
import { type CredentialAnswer, isMain, type QuestionAnswer, type ServerMessage } from '@mose/protocol';
import type { DomainLink } from './domain.ts';

/** Nothing kept yet: a card shows its own answer on its way. */
export type RequestsSlice = Readonly<Record<string, never>>;

export const INITIAL_REQUESTS: RequestsSlice = {};

/** What the host pushes for request cards beyond their chat items (nothing yet). */
export function requestsReducer(slice: RequestsSlice, _message: ServerMessage): RequestsSlice {
  return slice;
}

export class RequestsActions {
  readonly #link: DomainLink<RequestsSlice>;

  constructor(link: DomainLink<RequestsSlice>) {
    this.#link = link;
  }

  /** A choice card's answers by question id. */
  answerChoice(conversation: string, itemId: string, answers: Record<string, QuestionAnswer>): Promise<void> {
    return this.#answer(conversation, itemId, { answers });
  }

  /** A sign-in card: save carries the username and password (they go to the vault and nowhere else). */
  answerCredential(conversation: string, itemId: string, answer: CredentialAnswer): Promise<void> {
    return this.#answer(conversation, itemId, answer);
  }

  async #answer(conversation: string, itemId: string, answer: Record<string, unknown>): Promise<void> {
    await this.#link.request(
      { t: 'request.answer', itemId, answer, ...(isMain(conversation) ? {} : { conversation }) },
      'request.answered',
    );
  }
}
