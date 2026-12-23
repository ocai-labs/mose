import { describe, expect, it } from 'vitest';
import { plainSnippet } from '../src/search.ts';

describe('plainSnippet', () => {
  it('drops emphasis, code, heading, quote and list marks', () => {
    expect(plainSnippet('On it. Notes for **Plan the Kyoto trip** go here.')).toBe(
      'On it. Notes for Plan the Kyoto trip go here.',
    );
    expect(plainSnippet('# Title\n\n> quoted _word_\n- item one\n2. item `two` ~~old~~')).toBe(
      'Title quoted word item one item two old',
    );
  });

  it('keeps the words of links and pictures, not their addresses', () => {
    expect(plainSnippet('See [the plan](https://example.com/p) and ![a chart](/work/c.png).')).toBe(
      'See the plan and a chart.',
    );
  });

  it('leaves plain stars and underscores inside words alone', () => {
    expect(plainSnippet('2 * 3 = 6 and snake_case_name')).toBe('2 * 3 = 6 and snake_case_name');
  });

  it('joins lines and drops fences and tags', () => {
    expect(plainSnippet('```ts\nconst a = 1;\n```\n<b>bold</b>  end')).toBe('const a = 1; bold end');
  });
});
