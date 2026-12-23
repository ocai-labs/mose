import { describe, expect, it } from 'vitest';
import { MESSAGE_BREAK, splitReplyBreaks, withoutBreaks } from '../src/reply-breaks.ts';

const B = MESSAGE_BREAK;

describe('splitReplyBreaks', () => {
  it('cuts at each break, trims the parts and drops empty ones', () => {
    expect(splitReplyBreaks(`It is 12°C.${B}Rain after 3pm.\n${B}\nTake an umbrella?`, true)).toEqual([
      'It is 12°C.',
      'Rain after 3pm.',
      'Take an umbrella?',
    ]);
    expect(splitReplyBreaks(`${B}One.${B}${B}  ${B}`, true)).toEqual(['One.']);
    expect(splitReplyBreaks('', true)).toEqual([]);
    expect(splitReplyBreaks(B, true)).toEqual([]);
  });

  it('without a break a reply is one bubble, paragraphs and lists included', () => {
    const text = 'Two options:\n\n- A\n- B\n\nI would take A.';
    expect(splitReplyBreaks(text, true)).toEqual([text]);
  });

  it('takes the ways models write it: case, a space before the slash, no slash', () => {
    expect(splitReplyBreaks('a<message_break />b<MESSAGE_BREAK/>c<message_break>d', true)).toEqual([
      'a',
      'b',
      'c',
      'd',
    ]);
  });

  it('while the reply arrives, an unfinished break at its end does not show', () => {
    expect(splitReplyBreaks('First.<', false)).toEqual(['First.']);
    expect(splitReplyBreaks('First.\n<message_br', false)).toEqual(['First.']);
    expect(splitReplyBreaks('First.<message_break /', false)).toEqual(['First.']);
    expect(splitReplyBreaks(`First.${B}Sec`, false)).toEqual(['First.', 'Sec']);
    // Finished, a lone "<" is the reply's own text.
    expect(splitReplyBreaks('a <', true)).toEqual(['a <']);
    // Text that only looks like the start of something else stays.
    expect(splitReplyBreaks('x <b', false)).toEqual(['x <b']);
  });
});

describe('withoutBreaks', () => {
  it('turns each break into a paragraph break', () => {
    expect(withoutBreaks(`One.${B}\nTwo.`)).toBe('One.\n\nTwo.');
  });

  it('leaves a text with no break as it is', () => {
    expect(withoutBreaks('  as is \n')).toBe('  as is \n');
    expect(withoutBreaks('')).toBe('');
  });
});
