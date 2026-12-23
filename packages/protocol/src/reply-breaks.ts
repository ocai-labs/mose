// Where a reply breaks into its bubbles: the model puts MESSAGE_BREAK between the messages it means to send,
// and the chat shows each part as a bubble of its own. Where it breaks is the reply style's call (apps/host/src/chat/
// instructions.ts), never the client's: without a break a reply is one bubble, however many paragraphs or lists it
// holds. The reply is stored whole, breaks and all, so the model sees in its history how it broke its replies; every
// other reader (Activity, the review, memory, search, a topic's title) reads it through withoutBreaks.
// One pure function pair, shared by the host and the page (like reply-links.ts).
import { withoutCiteMarks } from './reply-marks.ts';

/** What the model writes between two messages of one reply. */
export const MESSAGE_BREAK = '<message_break/>';

/** A break as models write it: case and the space before the slash do not matter, and the slash may be missing. */
const BREAK = /<message_break\s*\/?>/gi;

/** An unfinished break at the end of a reply still arriving: "<", "<mess", "<message_break", "<message_break /". */
const PARTIAL = /<(?:m(?:e(?:s(?:s(?:a(?:g(?:e(?:_(?:b(?:r(?:e(?:a(?:k\s*\/?)?)?)?)?)?)?)?)?)?)?)?)?)?$/i;

/**
 * The reply's bubbles in order: its text cut at each break, each part trimmed, empty ones dropped ([] for a reply with
 * no words). While the reply still arrives (final false), an unfinished break at its end is left out, so it never
 * shows as text before it completes.
 */
export function splitReplyBreaks(text: string, final: boolean): string[] {
  const whole = final ? text : text.replace(PARTIAL, '');
  return whole
    .split(BREAK)
    .map(part => part.trim())
    .filter(part => part !== '');
}

/** Whether the text holds a break (no `g`: test keeps no state). */
const HAS_BREAK = /<message_break\s*\/?>/i;

/**
 * The reply as one text, each break a paragraph break and without citation marks (reply-marks.ts): what everything but
 * the chat's bubbles reads. A text with neither comes back as it is.
 */
export function withoutBreaks(text: string): string {
  const plain = withoutCiteMarks(text);
  return HAS_BREAK.test(plain) ? splitReplyBreaks(plain, true).join('\n\n') : plain;
}
