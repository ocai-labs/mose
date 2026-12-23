// A conversation's context use: how full the model's context was at its latest step (input tokens against the
// window). Kept in the transcript's meta, so the conversation's chat.reset has it after a restart too.
import { type ContextUse, ContextUseSchema } from '@mose/protocol';
import { type TokenSize, tokenSize } from '../shared/tokens.ts';
import type { ConversationStore } from './transcript.ts';

const KEY = 'context';

/** The use kept for the conversation; undefined before its first model step (or if unreadable). */
export function storedContextUse(store: ConversationStore): ContextUse | undefined {
  try {
    const parsed = ContextUseSchema.safeParse(JSON.parse(store.getMeta(KEY) ?? 'null'));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** The use after a step, kept (best effort: a store error only loses it at the next restart). */
export function keepContextUse(store: ConversationStore, tokens: number, size: TokenSize): ContextUse {
  const window = tokenSize(size);
  const context = { used: tokens, window, percent: Math.min(100, Math.round((tokens / window) * 100)) };
  try {
    store.setMeta(KEY, JSON.stringify(context));
  } catch (error) {
    console.error('[chat] storing the context use failed:', error);
  }
  return context;
}
