// The host owns the context. A turn sends its window's messages (window.ts) within a token budget, the
// last resort behind window rotation: when it is over, the oldest tool outputs are replaced by a short marker first
// (page text is the bulk of a browsing history), then the images and PDFs of older user messages (media.ts: a PDF
// counts by its pages), and only then are the oldest exchanges dropped, a whole exchange at a time so every tool
// result keeps its call. A dropped message blows the window's fuse: it rotates before the next turn.
// The text of user messages is never rewritten, and the newest user message keeps its files (a steered message must
// reach the model as sent).
import type { ModelMessage } from 'ai';
import { estimateTokens } from '../shared/tokens.ts';
import { mediaNote, mediaOrigin, mediaTokens } from './media.ts';

export const TRIMMED_OUTPUT = '[Output removed to save context. Run the tool again if you need it.]';

function partTokens(part: unknown): number {
  if (!part || typeof part !== 'object') return 0;
  const value = part as { type?: string; text?: string; output?: unknown; mediaType?: string };
  if (value.type === 'text' || value.type === 'reasoning') return estimateTokens(value.text ?? '');
  const media = mediaTokens(part);
  if (media !== undefined) return media;
  if (value.type === 'tool-result') return outputTokens(value.output);
  return estimateTokens(JSON.stringify(part));
}

function outputTokens(output: unknown): number {
  const value = output as { type?: string; value?: unknown };
  if (value?.type === 'content' && Array.isArray(value.value))
    return value.value.reduce((sum: number, item) => sum + partTokens(item), 0);
  return estimateTokens(typeof value?.value === 'string' ? value.value : JSON.stringify(value?.value ?? ''));
}

export function messageTokens(message: ModelMessage): number {
  const content = message.content;
  return (
    4 +
    (typeof content === 'string' ? estimateTokens(content) : content.reduce((sum, part) => sum + partTokens(part), 0))
  );
}

export const countTokens = (messages: readonly ModelMessage[]) =>
  messages.reduce((sum, message) => sum + messageTokens(message), 0);

const trimmedTool = (message: ModelMessage): ModelMessage =>
  message.role !== 'tool'
    ? message
    : {
        ...message,
        content: message.content.map(part =>
          part.type === 'tool-result' ? { ...part, output: { type: 'text' as const, value: TRIMMED_OUTPUT } } : part,
        ),
      };

const isTrimmed = (message: ModelMessage) =>
  message.role === 'tool' &&
  message.content.every(
    part => part.type !== 'tool-result' || (part.output.type === 'text' && part.output.value === TRIMMED_OUTPUT),
  );

const isMedia = (part: unknown) => mediaTokens(part) !== undefined;

/** A user message with its images and PDFs replaced by markers that say where they are. */
const trimmedMedia = (message: ModelMessage): ModelMessage =>
  message.role !== 'user' || typeof message.content === 'string'
    ? message
    : {
        ...message,
        content: message.content.map(part => (isMedia(part) ? mediaNote(mediaOrigin(part), 'trimmed') : part)),
      };

export interface Fitted {
  messages: ModelMessage[];
  tokens: number;
  /** Tool outputs and user messages' files replaced by a marker. */
  trimmedOutputs: number;
  droppedMessages: number;
}

/** `budget` is for the messages only (the system prompt and tools come on top). */
export function fitToBudget(input: readonly ModelMessage[], budget: number): Fitted {
  const messages = [...input];
  let tokens = countTokens(messages);
  let trimmedOutputs = 0;
  // The newest tool output is the one the model is working with: it stays.
  const lastTool = messages.findLastIndex(message => message.role === 'tool');
  for (let index = 0; index < lastTool && tokens > budget; index++) {
    const message = messages[index]!;
    if (message.role !== 'tool' || isTrimmed(message)) continue;
    const next = trimmedTool(message);
    tokens += messageTokens(next) - messageTokens(message);
    messages[index] = next;
    trimmedOutputs++;
  }
  // Then the files of older user messages, oldest first; the newest user message keeps its own.
  const lastUser = messages.findLastIndex(message => message.role === 'user');
  for (let index = 0; index < lastUser && tokens > budget; index++) {
    const message = messages[index]!;
    if (message.role !== 'user' || typeof message.content === 'string' || !message.content.some(isMedia)) continue;
    const next = trimmedMedia(message);
    tokens += messageTokens(next) - messageTokens(message);
    messages[index] = next;
    trimmedOutputs++;
  }
  let droppedMessages = 0;
  // Still over: drop whole exchanges from the start (up to the next user message), keeping the newest one.
  while (tokens > budget) {
    const next = messages.findIndex((message, index) => index > 0 && message.role === 'user');
    if (next <= 0) break;
    for (const message of messages.splice(0, next)) tokens -= messageTokens(message);
    droppedMessages += next;
  }
  return { messages, tokens, trimmedOutputs, droppedMessages };
}
