// The Ideas page's messages (packages/protocol ideas.ts). A refusal (a limit, an idea that is gone, a failed batch)
// reaches the page as an `input` error with its text.
import type { ClientMessageOf, ServerMessage } from '@mose/protocol';
import { InputError } from '../chat/conversation.ts';
import { IdeaError, type Ideas } from './ideas.ts';

type IdeaKinds = 'ideas.get' | 'ideas.regenerate' | 'ideas.seen' | 'ideas.feedback' | 'ideas.start' | 'ideas.configure';

export interface IdeaPageIo<P> {
  reply(page: P, message: ServerMessage): void;
  notYet(page: P, requestId: string | undefined): void;
}

async function refusing<T>(run: () => T | Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof IdeaError) throw new InputError(error.message);
    throw error;
  }
}

export function ideaHandlers<P>(
  ideas: Pick<Ideas, 'view' | 'refresh' | 'seen' | 'feedback' | 'start' | 'configure'> | undefined,
  io: IdeaPageIo<P>,
): { [K in IdeaKinds]: (page: P, message: ClientMessageOf<K>) => Promise<void> } {
  const answer = (page: P, requestId: string, state: ReturnType<Ideas['view']>) =>
    io.reply(page, { t: 'ideas.state', requestId, ideas: state });
  return {
    'ideas.get': async (page, { requestId }) => {
      if (!ideas) return io.notYet(page, requestId);
      answer(page, requestId, ideas.view());
    },
    'ideas.regenerate': async (page, { requestId }) => {
      if (!ideas) return io.notYet(page, requestId);
      answer(page, requestId, await refusing(() => ideas.refresh()));
    },
    'ideas.seen': async (page, { requestId }) => {
      if (!ideas) return io.notYet(page, requestId);
      answer(page, requestId, ideas.seen());
    },
    'ideas.feedback': async (page, { requestId, ideaId, catalogId, kind }) => {
      if (!ideas) return io.notYet(page, requestId);
      answer(page, requestId, await refusing(() => ideas.feedback({ ideaId, catalogId }, kind)));
    },
    'ideas.start': async (page, { requestId, ideaId, catalogId }) => {
      if (!ideas) return io.notYet(page, requestId);
      const started = await refusing(() => ideas.start({ ideaId, catalogId }));
      io.reply(page, { t: 'ideas.started', requestId, ...started });
    },
    'ideas.configure': async (page, { requestId, settings }) => {
      if (!ideas) return io.notYet(page, requestId);
      answer(page, requestId, await refusing(() => ideas.configure(settings)));
    },
  };
}
