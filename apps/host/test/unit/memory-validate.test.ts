// The host's checks on a memory rewrite, without a model: budget, 📌 lines, secrets, the deletion ratio, open NOW
// items, the fixed formats, the NOW guard and the standing-rule test.
import { describe, expect, it } from 'vitest';
import { isStandingRule } from '../../src/memory/standing-rule.ts';
import {
  guardNowRewrite,
  PERSON_NOTE,
  repairStructure,
  validateRewrite,
  validateStructure,
  validateUserEdit,
} from '../../src/memory/validate.ts';

describe('memory rewrite validation', () => {
  it('rejects over-budget English and CJK content', () => {
    expect(validateRewrite('USER.md', '', 'a'.repeat(6000)).ok).toBe(true);
    expect(validateRewrite('USER.md', '', 'a'.repeat(6001)).problems.join()).toContain('budget');
    expect(validateRewrite('people/a.md', '', 'う'.repeat(801)).problems.join()).toContain('budget');
  });

  it('lets a forget that does not grow a file through even when the file is already over budget', () => {
    const journal = `${'Long journal line. '.repeat(1400)}\n- avoids red-eye flights\n`;
    const after = journal.replace('- avoids red-eye flights\n', '');
    expect(validateRewrite('journal/2026-10-19.md', journal, after).ok).toBe(false);
    expect(validateRewrite('journal/2026-10-19.md', journal, after, { forget: true }).ok).toBe(true);
    expect(validateRewrite('journal/2026-10-19.md', journal, `${journal}more`, { forget: true }).ok).toBe(false);
    // A forget still never leaves a secret.
    expect(validateRewrite('journal/2026-10-19.md', journal, `${after}password: swordfish`, { forget: true }).ok).toBe(
      false,
    );
  });

  it('keeps 📌 lines, whitespace aside', () => {
    const before = '# User\n- Tea   daily 📌\n- A\n- B';
    expect(validateRewrite('USER.md', before, before.replace('   ', ' ')).ok).toBe(true);
    expect(validateRewrite('USER.md', before, '# User\n- A\n- B').problems.join()).toContain('📌');
    // A forget the user asked for may drop a pinned line.
    expect(validateRewrite('USER.md', before, '# User\n- A\n- B', { forget: true }).ok).toBe(true);
  });

  it.each([
    'password: swordfish',
    'verification code: 573829',
    'sk-test_not_a_real_token',
    '4111 1111 1111 1111',
    '11010519491231002X',
  ])('refuses sensitive text: %s', secret => {
    expect(validateRewrite('USER.md', '', secret).problems).toContain('Contains sensitive information');
    expect(validateRewrite('USER.md', '', secret, { forget: true }).ok).toBe(false);
  });

  it('allows at most a third of the lines deleted, duplicates counted, except into archive/', () => {
    expect(validateRewrite('USER.md', 'A\nB\nC', 'A\nB').ok).toBe(true);
    expect(validateRewrite('USER.md', 'A\nB\nC', 'A').problems.join()).toContain('one third');
    expect(validateRewrite('USER.md', 'A\nA\nA', 'A').ok).toBe(false);
    expect(validateRewrite('archive/projects/a.md', 'A\nB\nC', 'A').ok).toBe(true);
    expect(validateRewrite('archive/projects/a.md', 'A 📌\nB\nC', 'A').ok).toBe(false);
  });

  it('keeps every open NOW item unless it is ticked or marked as moved', () => {
    const before = '# NOW\n- [ ] Call Alice\n- [ ] Book flight\n- Other';
    for (const replacement of ['- [x] Call Alice', '- [ ] Call Alice → moved to projects/trip.md'])
      expect(validateRewrite('NOW.md', before, before.replace('- [ ] Call Alice', replacement)).ok).toBe(true);
    expect(validateRewrite('NOW.md', before, before.replace('- [ ] Call Alice\n', '')).problems.join()).toContain(
      'open NOW item',
    );
    expect(validateRewrite('NOW.md', before, before.replace('- [ ] Call Alice', '- [x] Call Bob')).ok).toBe(false);
    // A row a checkpoint removed on purpose is not missing.
    expect(
      validateRewrite('NOW.md', before, before.replace('- [ ] Call Alice\n', ''), { resolvedNow: ['- [ ] Call Alice'] })
        .ok,
    ).toBe(true);
    // Ticking the only item of a short NOW.md is not a deletion.
    expect(
      validateRewrite('NOW.md', '# NOW\n- [ ] Call Alice (2026-10-19)', '# NOW\n- [x] Call Alice (2026-10-19)').ok,
    ).toBe(true);
  });

  it('checks the fixed format of people pages and repairs the host-kept fields', () => {
    const page = `---\ndisplay_name: Anna\nsummary: Sister\nrank: 1\nupdated: 2026-01-01\n---\n# Anna\n\n## Facts\n- Likes tea\n\n## History\n- 2026-10-01 Visited`;
    expect(validateStructure('people/anna.md', page)).toEqual([]);
    expect(validateStructure('people/anna.md', '# Anna')).toEqual([
      'Missing YAML frontmatter (the file must begin with ---)',
    ]);
    expect(validateStructure('people/anna.md', page.replace('- 2026-10-01 Visited', '- Visited')).join()).toContain(
      'History entry must start with a date',
    );
    const repaired = repairStructure('people/anna.md', page, '2026-10-19');
    expect(repaired).toContain('updated: 2026-10-19');
    expect(repaired).toContain(PERSON_NOTE);
    expect(validateStructure('USER.md', 'anything')).toEqual([]);
  });

  it('allows only open, dated NOW rows that are not standing rules, at most one per candidate', () => {
    const before = '# NOW\n- [ ] Call Alice (2026-10-18)';
    const dated = guardNowRewrite(before, `${before}\n- [ ] Pay rent`, 1, '2026-10-19');
    expect(dated).toEqual({ content: `${before}\n- [ ] Pay rent (2026-10-19)`, problems: [] });
    expect(guardNowRewrite(before, `${before}\n- Pay rent`, 1, '2026-10-19').problems.join()).toContain('open items');
    expect(
      guardNowRewrite(before, `${before}\n- [ ] Always answer in English`, 1, '2026-10-19').problems.join(),
    ).toContain('Standing preferences');
    expect(guardNowRewrite(before, `${before}\n- [ ] A\n- [ ] B`, 1, '2026-10-19').problems.join()).toContain(
      'more than 1 candidates',
    );
    // A ticked old row is not new.
    expect(guardNowRewrite(before, '# NOW\n- [x] Call Alice (2026-10-18)', 0, '2026-10-19').problems).toEqual([]);
  });
});

describe('standing rules', () => {
  it.each([
    ['Always reply in English', true],
    ['From now on book aisle seats', true],
    ['以后都用中文回复', true],
    ['每次出差都订靠窗座位', true],
    ['Call Alice tomorrow', false],
    ['Always on 2026-10-20 the dentist', false],
    ['以后 12月3日 去医院', false],
  ])('%s → %s', (text, rule) => {
    expect(isStandingRule(text)).toBe(rule);
  });
});

describe('user edit validation', () => {
  it('looks for secrets line by line: a word at the end of a line does not take the next line as its value', () => {
    const agents =
      '# AGENTS\n- Never store the password\n- Ask first\n- 不要记密码\n- 先问\n- Never ask for an OTP\nCheck in';
    const edited = `${agents}\n- Keep it short`;
    expect(validateUserEdit('AGENTS.md', agents, edited)).toEqual({ ok: true, problems: [] });
    expect(validateRewrite('AGENTS.md', agents, edited).ok).toBe(true);
    for (const secret of ['- password: hunter2', '- 密码是 abc123', '- token sk-abcdef'])
      expect(validateUserEdit('AGENTS.md', agents, `${agents}\n${secret}`).problems, secret).toEqual([
        'Contains sensitive information',
      ]);
  });
});
