// The password vault: the site of a sign-in, AES-256-GCM at rest with the entry bound to its site, the key made once,
// edits and refusals the page reads, and saved passwords hidden from everything the model and pages see. Also the
// sign-in card's own check: a password goes to the vault and the card keeps only the username and id.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { answerCredential } from '../../src/credentials/card.ts';
import { CredentialVault, siteOf, VaultRefusal } from '../../src/credentials/vault.ts';
import { RequestRefusal } from '../../src/requests/cards.ts';
import { Redactor } from '../../src/shared/redact.ts';
import { runTool } from '../../src/tools/wrapper.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function onDisk() {
  const dir = mkdtempSync(join(tmpdir(), 'mose-vault-'));
  dirs.push(dir);
  return { file: join(dir, 'credentials.json'), keyFile: join(dir, 'vault.key') };
}

describe('siteOf', () => {
  it.each([
    ['https://accounts.example.com/login?next=/', 'example.com'],
    ['example.com', 'example.com'],
    ['https://www.bbc.co.uk/', 'bbc.co.uk'],
    ['https://alice.github.io/app', 'alice.github.io'],
    ['http://192.168.1.10:8080/', '192.168.1.10'],
    ['http://router/', 'router'],
  ])('%s is %s', (input, site) => expect(siteOf(input)).toBe(site));
  it.each(['', 'ftp://example.com/', 'javascript:alert(1)', 'not a host!'])('refuses %j', input =>
    expect(siteOf(input)).toBeUndefined(),
  );
});

describe('the vault', () => {
  it('keeps passwords encrypted on disk and gives one back only through reveal', () => {
    const paths = onDisk();
    const vault = new CredentialVault(paths);
    const entry = vault.save({ site: 'https://accounts.example.com/login', username: 'alice', password: 'hunter2!x' });
    expect(entry).toMatchObject({ site: 'example.com', username: 'alice' });
    expect(JSON.stringify(vault.list())).not.toContain('hunter2');
    expect(readFileSync(paths.file, 'utf8')).not.toContain('hunter2');
    expect(readFileSync(paths.keyFile, 'utf8').trim()).toMatch(/^[A-Za-z0-9+/]{43}=$/);
    const again = new CredentialVault(paths);
    expect(again.reveal(entry.id)).toEqual({ site: 'example.com', username: 'alice', password: 'hunter2!x' });
    expect(again.get(entry.id)?.lastUsedAt).toBeTruthy();
  });

  it('cannot decrypt with another key, and an entry moved to another site does not decrypt', () => {
    const paths = onDisk();
    const vault = new CredentialVault(paths);
    const entry = vault.save({ site: 'example.com', username: 'alice', password: 'hunter2!x' });
    const otherKey = new CredentialVault({ file: paths.file, envKey: Buffer.alloc(32, 7).toString('base64') });
    expect(() => otherKey.reveal(entry.id)).toThrow(/could not be decrypted/);
    const stored = JSON.parse(readFileSync(paths.file, 'utf8'));
    stored.credentials[0].site = 'evil.example';
    writeFileSync(paths.file, JSON.stringify(stored));
    expect(() => new CredentialVault(paths).reveal(entry.id)).toThrow(/could not be decrypted/);
  });

  it('replaces the password of the same site and username; an edit keeps the password; delete removes', () => {
    const vault = new CredentialVault();
    const first = vault.save({ site: 'example.com', username: 'alice', password: 'one-pass' });
    const second = vault.save({ site: 'www.example.com', username: 'alice', password: 'two-pass' });
    expect(second.id).toBe(first.id);
    expect(vault.list()).toHaveLength(1);
    vault.save({ id: first.id, username: 'alice@example.com' });
    expect(vault.reveal(first.id)).toMatchObject({ username: 'alice@example.com', password: 'two-pass' });
    vault.delete(first.id);
    expect(vault.list()).toEqual([]);
  });

  it('refuses incomplete input with text for the page', () => {
    const vault = new CredentialVault();
    const refused = (run: () => unknown) => {
      try {
        run();
      } catch (error) {
        expect(error).toBeInstanceOf(VaultRefusal);
        return (error as Error).message;
      }
      throw new Error('not refused');
    };
    expect(refused(() => vault.save({ site: 'example.com', username: ' ', password: 'x' }))).toMatch('username');
    expect(refused(() => vault.save({ site: 'example.com', username: 'alice' }))).toMatch('password');
    expect(refused(() => vault.save({ site: '', username: 'alice', password: 'x' }))).toMatch('website');
    expect(refused(() => vault.save({ id: 'cred_missing', username: 'alice' }))).toMatch('no longer exists');
    expect(refused(() => vault.delete('cred_missing'))).toMatch('no longer exists');
  });

  it('hides saved passwords from what a tool returns to the model and the card', async () => {
    const vault = new CredentialVault();
    vault.save({ site: 'example.com', username: 'alice', password: 'hunter2!x' });
    vault.save({ site: 'other.org', username: 'bob', password: 'abc' });
    const redactor = new Redactor([], text => vault.redact(text));
    expect(redactor.text('my password is hunter2!x, ok')).toBe('my password is [hidden], ok');
    // Too short to look for: it would hide ordinary words.
    expect(redactor.text('abc stays')).toBe('abc stays');
    const finished: unknown[] = [];
    const outcome = await runTool(
      {
        name: 'browser_read_page',
        description: '',
        inputSchema: {} as never,
        execute: async () => ({ success: true, content: [{ type: 'text', text: '{"text":"pw: hunter2!x"}' }] }),
      },
      {},
      'c1',
      {
        current: () => true,
        signal: new AbortController().signal,
        markBrowserUsed: () => {},
        cards: { start: () => {}, finish: (...args: unknown[]) => finished.push(args) },
        redactor,
      } as never,
    );
    expect(JSON.stringify(outcome)).not.toContain('hunter2');
    expect(JSON.stringify(finished)).not.toContain('hunter2');
  });

  it('hides a password also as a URL, a form, JSON or HTML would encode it', () => {
    const vault = new CredentialVault();
    const password = `p@ss w/rd&"<x>'+é`;
    vault.save({ site: 'example.com', username: 'alice', password });
    const forms = [
      password,
      encodeURIComponent(password),
      encodeURIComponent(password).toLowerCase(),
      new URLSearchParams({ p: password }).toString().slice(2),
      encodeURIComponent(password).replace(/%20/g, '+'),
      JSON.stringify(password).slice(1, -1),
      'p@ss w/rd&amp;&quot;&lt;x&gt;&#39;+é',
      'p@ss w/rd&amp;&quot;&lt;x&gt;&#x27;+é',
      'p@ss w/rd&amp;"&lt;x&gt;\'+é',
    ];
    for (const form of forms) expect(vault.redact(`before ${form} after`), form).toBe('before [hidden] after');
    expect(vault.redact(`https://example.com/cb?pw=${encodeURIComponent(password)}&next=/`)).toBe(
      'https://example.com/cb?pw=[hidden]&next=/',
    );
    expect(vault.redact(JSON.stringify({ url: `https://example.com/?q=${encodeURIComponent(password)}` }))).toBe(
      '{"url":"https://example.com/?q=[hidden]"}',
    );
  });

  it('hides a short password only where it stands alone, so ordinary words and numbers stay readable', () => {
    const vault = new CredentialVault();
    vault.save({ site: 'example.com', username: 'alice', password: '2024' });
    vault.save({ site: 'other.org', username: 'bob', password: 'home' });
    vault.save({ site: 'third.net', username: 'carol', password: 'longpass99' });
    expect(vault.redact('In 20240 the homepage of home2024 opened')).toBe('In 20240 the homepage of home2024 opened');
    expect(vault.redact('pin 2024, /login?pw=home&x=1, "home"')).toBe(
      'pin [hidden], /login?pw=[hidden]&x=1, "[hidden]"',
    );
    // Eight characters or more: hidden even inside a longer word.
    expect(vault.redact('xxlongpass99yy')).toBe('xx[hidden]yy');
  });
});

describe('the sign-in card', () => {
  it('saves the password in the vault and shows only the username and id; decline and self as they are', () => {
    const vault = new CredentialVault();
    const check = answerCredential(vault);
    const saved = check({ site: 'example.com' }, { action: 'save', username: ' alice ', password: 'hunter2!x' });
    const id = vault.list('example.com')[0]!.id;
    expect(saved).toEqual({ status: 'answered', result: { action: 'save', username: 'alice', credentialId: id } });
    expect(JSON.stringify(saved)).not.toContain('hunter2');
    expect(vault.reveal(id).password).toBe('hunter2!x');
    expect(check({ site: 'example.com' }, { action: 'self' })).toEqual({
      status: 'answered',
      result: { action: 'self' },
    });
    expect(check({ site: 'example.com' }, { action: 'decline' })).toEqual({ status: 'declined' });
  });

  it('puts a new password on the saved sign-in it names, and refuses a save without a password', () => {
    const vault = new CredentialVault();
    const entry = vault.save({ site: 'example.com', username: 'alice', password: 'old-pass' });
    const check = answerCredential(vault);
    check(
      { site: 'example.com', username: 'alice', credentialId: entry.id },
      { action: 'save', username: 'alice', password: 'new-pass' },
    );
    expect(vault.list()).toHaveLength(1);
    expect(vault.reveal(entry.id).password).toBe('new-pass');
    expect(() => check({ site: 'example.com' }, { action: 'save', username: 'alice' })).toThrow(RequestRefusal);
    expect(() => check({ site: 'example.com' }, { action: 'save', username: '', password: 'x' })).toThrow(
      RequestRefusal,
    );
  });
});
