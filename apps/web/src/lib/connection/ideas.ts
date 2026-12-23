// The Ideas page's slice of the page's domains: the state the host pushes in `agent.ideas` (after welcome and whenever
// it changes); actions send ids only, and the host answers with the new state, or with the text Start puts in the chat.
import type { IdeaSettings, IdeasState, ServerMessage } from '@mose/protocol';
import type { DomainLink } from './domain.ts';

export interface IdeasSlice {
  /** Undefined until the host sends it; kept as last heard while offline. */
  state: IdeasState | undefined;
}

export const INITIAL_IDEAS: IdeasSlice = { state: undefined };

export function ideasReducer(slice: IdeasSlice, message: ServerMessage): IdeasSlice {
  if (message.t === 'agent.ideas') {
    const { t: _t, ...state } = message;
    return { state };
  }
  if (message.t === 'ideas.state') return { state: message.ideas };
  return slice;
}

/** A personal idea or a catalogue entry. */
export type IdeaTarget = { ideaId: string } | { catalogId: string };

export class IdeasActions {
  readonly #link: DomainLink<IdeasSlice>;

  constructor(link: DomainLink<IdeasSlice>) {
    this.#link = link;
  }

  async get(): Promise<void> {
    await this.#link.request({ t: 'ideas.get' }, 'ideas.state');
  }

  /** A new batch now; rejects with the host's reason (none left today, it failed). */
  async regenerate(): Promise<void> {
    await this.#link.request({ t: 'ideas.regenerate' }, 'ideas.state');
  }

  async seen(): Promise<void> {
    await this.#link.request({ t: 'ideas.seen' }, 'ideas.state');
  }

  async feedback(target: IdeaTarget, kind: 'more_like_this' | 'not_interested'): Promise<void> {
    await this.#link.request({ t: 'ideas.feedback', ...target, kind }, 'ideas.state');
  }

  /** Recorded as started; resolves with the text for the main chat's composer. */
  async start(target: IdeaTarget): Promise<string> {
    return (await this.#link.request({ t: 'ideas.start', ...target }, 'ideas.started')).prompt;
  }

  async configure(settings: Partial<IdeaSettings>): Promise<void> {
    await this.#link.request({ t: 'ideas.configure', settings }, 'ideas.state');
  }
}
