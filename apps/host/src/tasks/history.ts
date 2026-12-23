// A delegated task's own history, compacted as it grows: the newest KEEP_STEPS steps stay verbatim (slimmed: no
// images, long tool outputs clipped), older ones fold into a short progress note of one line per step. Page dumps and
// screenshots are never kept whole. No model call: the fold is mechanical, so it is cheap and cannot drift.
import type { ModelMessage } from 'ai';
import type { DelegatedTask, TaskHistory } from './types.ts';

/** Steps kept verbatim. */
export const KEEP_STEPS = 4;
/** The longest tool output (or text part) a kept step holds. */
export const OUTPUT_MAX = 2000;
/** The longest progress note; the oldest lines go first. */
export const NOTE_MAX = 3000;
export const IMAGE_REMOVED = '[image removed]';
const CLIPPED = '… [clipped]';
const EARLIER = '- (earlier steps left out)';

export const emptyHistory = (): TaskHistory => ({ note: '', steps: [] });

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}${CLIPPED}` : text);
const oneLine = (text: string, max: number) => clip(text.replace(/\s+/g, ' ').trim(), max);

type Part = { type: string; text?: string; output?: Output; [key: string]: unknown };
type Output = { type: string; value?: unknown };

/** A tool result's output as plain text (text parts joined), and how many images it had. */
function outputParts(output: Output | undefined): { text: string; images: number } {
  if (!output) return { text: '', images: 0 };
  if (output.type === 'content' && Array.isArray(output.value)) {
    const parts = output.value as Part[];
    const texts = parts.filter(part => part.type === 'text').map(part => part.text ?? '');
    return { text: texts.filter(Boolean).join('\n'), images: parts.length - texts.length };
  }
  if (typeof output.value === 'string') return { text: output.value, images: 0 };
  return { text: output.value === undefined ? '' : JSON.stringify(output.value), images: 0 };
}
const outputText = (output: Output | undefined) => outputParts(output).text;

/** The output, without images (each one marked) and its text at most OUTPUT_MAX characters. */
function slimOutput(output: Output): Output {
  if (output.type === 'content') {
    const { text, images } = outputParts(output);
    return { type: 'text', value: [clip(text, OUTPUT_MAX), ...Array(images).fill(IMAGE_REMOVED)].join('\n') };
  }
  if (typeof output.value === 'string') return { ...output, value: clip(output.value, OUTPUT_MAX) };
  if ((output.type === 'json' || output.type === 'error-json') && JSON.stringify(output.value).length > OUTPUT_MAX)
    return { type: output.type === 'json' ? 'text' : 'error-text', value: clip(outputText(output), OUTPUT_MAX) };
  return output;
}

function slimPart(part: Part): Part {
  if (part.type === 'image' || part.type === 'file') return { type: 'text', text: IMAGE_REMOVED };
  if (part.type === 'text' && typeof part.text === 'string') return { ...part, text: clip(part.text, OUTPUT_MAX) };
  if (part.type === 'tool-result' && part.output) return { ...part, output: slimOutput(part.output) };
  return part;
}

/** A message as a kept step holds it: images out, long outputs and texts clipped. */
export function slimMessage(message: ModelMessage): ModelMessage {
  if (typeof message.content === 'string')
    return message.role === 'system'
      ? message
      : ({ ...message, content: clip(message.content, OUTPUT_MAX) } as ModelMessage);
  return { ...message, content: (message.content as Part[]).map(slimPart) } as ModelMessage;
}

const partsOf = (message: ModelMessage): Part[] =>
  typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : (message.content as Part[]);

/** A part of a folded step, in a few words; undefined for what the note leaves out (reasoning, empty text). */
function partLine(role: ModelMessage['role'], part: Part): string | undefined {
  if (part.type === 'text' && role === 'user') return `Continued: ${oneLine(part.text ?? '', 300)}`;
  if (part.type === 'text' && role === 'assistant' && part.text?.trim()) return `said: ${oneLine(part.text, 200)}`;
  if (part.type === 'tool-call') return `${String(part.toolName)} ${oneLine(JSON.stringify(part.input ?? {}), 150)}`;
  if (part.type !== 'tool-result') return undefined;
  const failed = part.output?.type?.startsWith('error') ? 'failed: ' : '';
  return `→ ${failed}${oneLine(outputText(part.output), 150) || '(no output)'}`;
}

/** One line for a folded step: what the worker said, the tools it called with their inputs, and what came back. */
export function foldStep(messages: readonly ModelMessage[]): string {
  const said = messages.flatMap(message => partsOf(message).flatMap(part => partLine(message.role, part) ?? []));
  return `- ${said.join('; ') || '(nothing)'}`;
}

/** The note with these lines added at the end, its oldest lines dropped to stay within NOTE_MAX. */
function noteWith(note: string, lines: readonly string[]): string {
  const all = [...note.split('\n').filter(line => line && line !== EARLIER), ...lines];
  let dropped = false;
  while (all.length > 1 && [EARLIER, ...all].join('\n').length > NOTE_MAX) {
    all.shift();
    dropped = true;
  }
  return (dropped ? [EARLIER, ...all] : all).join('\n');
}

/** The history with one more step (or continuation) at the end, compacted. */
export function addStep(history: TaskHistory, messages: readonly ModelMessage[], keep = KEEP_STEPS): TaskHistory {
  if (!messages.length) return history;
  const steps = [...history.steps, messages.map(slimMessage)];
  const folded = steps.splice(0, Math.max(0, steps.length - keep));
  return { note: folded.length ? noteWith(history.note, folded.map(foldStep)) : history.note, steps };
}

/** The first message a run starts with: the goal, what was added to it since, and the progress note. */
export function openingText(task: Pick<DelegatedTask, 'goal' | 'addenda' | 'history'>): string {
  const parts = [task.goal];
  if (task.addenda.length)
    parts.push(`Added to the goal since, oldest first:\n${task.addenda.map(text => `- ${text}`).join('\n')}`);
  if (task.history.note)
    parts.push(
      `Your earlier steps on this task, summarized (the latest ones follow as they happened):\n${task.history.note}`,
    );
  return parts.join('\n\n');
}

/** What a run sends the worker: the opening message, then the kept steps as they happened. */
export function runMessages(task: Pick<DelegatedTask, 'goal' | 'addenda' | 'history'>): ModelMessage[] {
  return [{ role: 'user', content: [{ type: 'text', text: openingText(task) }] }, ...task.history.steps.flat()];
}
