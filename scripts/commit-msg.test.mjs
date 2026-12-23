import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commitMessageProblem } from './commit-msg.mjs';

test('accepts Conventional Commits headers', () => {
  for (const message of [
    'refactor: split the browser tools and the console',
    'feat(host): add the scheduler',
    'fix(browser-tools,stack)!: drop the handoff argument',
    'docs: release plan\n\nThe body explains why.\n',
    '# a comment git strips\nchore: bump Biome\n',
  ])
    assert.equal(commitMessageProblem(message), undefined, message);
});

test('lets through the messages git writes itself', () => {
  for (const message of ['Merge branch main into m2', 'Revert "feat: x"', 'fixup! feat: x', 'squash! fix: y'])
    assert.equal(commitMessageProblem(message), undefined, message);
});

test('refuses other messages, naming the problem', () => {
  const cases = [
    ['Link cards with Open Graph pictures', /type\(scope\): summary/],
    ['Refactor: capital type', /type\(scope\): summary/],
    ['feature: not a type', /type\(scope\): summary/],
    ['feat:no space', /type\(scope\): summary/],
    ['feat(Host): upper-case scope', /type\(scope\): summary/],
    [`feat: ${'x'.repeat(100)}`, /keep it to 100/],
    ['feat: header\nbody right after', /blank line/],
    ['# only a comment\n\n', /empty/],
  ];
  for (const [message, problem] of cases) assert.match(commitMessageProblem(message) ?? '', problem, message);
});
