import { describe, expect, it } from 'vitest';
import { withoutBreaks } from '../src/reply-breaks.ts';
import { withoutCiteMarks } from '../src/reply-marks.ts';

const mark = (id: string) => `cite${id}`;

describe('withoutCiteMarks', () => {
  it('takes citation marks out, with the spaces before them', () => {
    expect(withoutCiteMarks(`Node 26 is LTS ${mark('turn0search0')}. Next ${mark('a')}${mark('b')} line`)).toBe(
      'Node 26 is LTS. Next line',
    );
  });

  it('leaves text without marks as it is', () => {
    const text = 'a ; b  .';
    expect(withoutCiteMarks(text)).toBe(text);
  });

  it('hides a mark still arriving while the reply streams, and keeps it out once final', () => {
    expect(withoutCiteMarks('Node 26 citetur', false)).toBe('Node 26');
    expect(withoutCiteMarks(`Node 26 ${mark('x')}`, false)).toBe('Node 26');
  });

  it('is part of the plain text every other reader gets', () => {
    expect(withoutBreaks(`One ${mark('x')}.\n<message_break/>\nTwo.`)).toBe('One.\n\nTwo.');
  });
});
