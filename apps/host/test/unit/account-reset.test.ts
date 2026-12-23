// pnpm account:reset: a forgotten password or a fresh start removes the account file, and nothing else.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resetAccount } from '../../scripts/account-reset.ts';
import { Accounts } from '../../src/server/accounts.ts';

const script = resolve(import.meta.dirname, '../../scripts/account-reset.ts');
/** pnpm account:reset, as the root package.json runs it, against a state directory. */
const run = (stateDir: string) =>
  execFileSync(process.execPath, [script], { env: { ...process.env, MOSE_STATE_DIR: stateDir }, encoding: 'utf8' });

describe('pnpm account:reset', () => {
  it('removes the account and its sessions and leaves the rest of the state', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'account-reset-'));
    const accounts = new Accounts(join(stateDir, 'account.json'));
    const { token } = (await accounts.create('owner', 'correct horse'))!;
    writeFileSync(join(stateDir, 'settings.json'), '{"timeZone":"UTC"}');

    expect(run(stateDir)).toContain('Removed the account');
    expect(existsSync(join(stateDir, 'account.json'))).toBe(false);
    expect(readFileSync(join(stateDir, 'settings.json'), 'utf8')).toBe('{"timeZone":"UTC"}');
    // The running host's store sees it at once: nobody is signed in and the page offers "create account" again.
    expect(accounts.exists()).toBe(false);
    expect(accounts.authenticate(token)).toBeUndefined();
    expect(await accounts.create('owner', 'a new password')).toBeDefined();

    expect(resetAccount(stateDir)).toBe(true);
    expect(run(stateDir)).toContain('There is no account');
  });
});
