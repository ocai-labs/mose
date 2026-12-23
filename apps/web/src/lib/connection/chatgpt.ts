// Settings → AI services → ChatGPT's slice of the page's state and its requests: the ChatGPT sign-in the `chatgpt`
// service runs on. The host sends chatgpt.state on every change (a sign-in finished in another tab, a sign-out, a sign-in that
// ended by itself, a device sign-in whose code was entered); it carries the account's email and plan, never a token.
import type { ChatGptState, ServerMessage, ServerMessageOf } from '@mose/protocol';
import type { DomainLink } from './domain.ts';
import type { RequestMessage } from './transport.ts';

/** Starting a sign-in opens a port on the host; a paste waits for OpenAI's token endpoint. */
const SIGN_IN_MS = 30_000;

export interface ChatGptSlice {
  /** What the host last said; undefined until it says anything. */
  state?: ChatGptState;
}

export const INITIAL_CHATGPT: ChatGptSlice = {};

/** A chatgpt.state message without its message fields. */
function stateOf({ t: _t, requestId: _id, ...state }: ServerMessageOf<'chatgpt.state'>): ChatGptState {
  return state;
}

export function chatgptReducer(slice: ChatGptSlice, message: ServerMessage): ChatGptSlice {
  return message.t === 'chatgpt.state' ? { ...slice, state: stateOf(message) } : slice;
}

export class ChatGptActions {
  readonly #link: DomainLink<ChatGptSlice>;

  constructor(link: DomainLink<ChatGptSlice>) {
    this.#link = link;
  }

  async #ask(message: RequestMessage, timeout?: number): Promise<ChatGptState> {
    const state = stateOf(await this.#link.request(message, 'chatgpt.state', timeout));
    this.#link.update(slice => ({ ...slice, state }));
    return state;
  }

  get(): Promise<ChatGptState> {
    return this.#ask({ t: 'chatgpt.get' });
  }

  /** A new sign-in; its state carries the page to open, and for a device sign-in the code to enter there. */
  signIn(method: 'browser' | 'device' = 'browser'): Promise<ChatGptState> {
    return this.#ask({ t: 'chatgpt.signIn', ...(method === 'device' ? { method } : {}) }, SIGN_IN_MS);
  }

  /** The address the browser ended on; a wrong one rejects with the host's words and the sign-in goes on. */
  paste(url: string): Promise<ChatGptState> {
    return this.#ask({ t: 'chatgpt.paste', url: url.trim() }, SIGN_IN_MS);
  }

  cancel(): Promise<ChatGptState> {
    return this.#ask({ t: 'chatgpt.cancel' });
  }

  signOut(): Promise<ChatGptState> {
    return this.#ask({ t: 'chatgpt.signOut' });
  }
}
