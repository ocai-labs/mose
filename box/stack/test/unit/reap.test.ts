import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { findRunners, isOwnedRunner, RUNNER } from '../../src/reap.ts';

const argv = (...args: string[]) => `${args.join('\0')}\0`;

it('matches only browser-tools runners with this exact owner tag', () => {
  expect(isOwnedRunner(argv('node', RUNNER, '--owner=abc'), '--owner=abc')).toBe(true);
  expect(isOwnedRunner(argv('node', RUNNER, '--owner=abcd'), '--owner=abc')).toBe(false);
  expect(isOwnedRunner(argv('node', '/app/console.mjs', '--owner=abc'), '--owner=abc')).toBe(false);
  expect(isOwnedRunner(argv('node', '-e', `x ${RUNNER} --owner=abc`), '--owner=abc')).toBe(false);
});

it('finds the owned runners in a /proc listing, never itself, skipping processes that vanish', () => {
  const proc = mkdtempSync(join(tmpdir(), 'reap-proc-'));
  try {
    const add = (pid: number, cmdline?: string) => {
      mkdirSync(join(proc, String(pid)));
      if (cmdline !== undefined) writeFileSync(join(proc, String(pid), 'cmdline'), cmdline);
    };
    add(10, argv('node', RUNNER, '--owner=abc'));
    add(11, argv('node', RUNNER, '--owner=other'));
    add(12, argv('node', RUNNER, '--owner=abc'));
    add(13); // Gone between readdir and read.
    mkdirSync(join(proc, 'self'));
    expect(findRunners('--owner=abc', 12, proc)).toEqual([10]);
  } finally {
    rmSync(proc, { recursive: true, force: true });
  }
});
