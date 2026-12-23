import type { CredentialEntry } from '@mose/protocol';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  AddLoginForm,
  CredentialDetail,
  EditLoginForm,
  PasswordList,
  Passwords,
} from '@/components/settings/passwords.tsx';
import { SettingsPageHeader } from '@/components/settings/shared.tsx';
import { settingsAction } from '@/hooks/use-settings.ts';
import { AppContext } from '@/lib/connection/context.ts';
import { Session } from '@/lib/connection/session.ts';
import { credentialChange, maskUsername, sortCredentials } from '@/lib/credentials.ts';
import { type FakeSocket, fakeTransport, settle } from './helpers.tsx';

// Fictional data only.
const entry = (id: string, site: string, username: string, extra: Partial<CredentialEntry> = {}): CredentialEntry => ({
  id,
  site,
  username,
  createdAt: '2026-11-01T10:00:00.000Z',
  updatedAt: '2026-11-01T10:00:00.000Z',
  ...extra,
});

function render(node: ReactNode, online = true) {
  const session = new Session(fakeTransport().transport);
  session.store.set(state => ({ ...state, link: online ? 'open' : 'connecting' }));
  return renderToStaticMarkup(<AppContext value={{ session }}>{node}</AppContext>);
}

async function connect() {
  const { transport, sockets } = fakeTransport();
  const session = new Session(transport);
  session.start();
  await settle();
  const socket = sockets[0]! as FakeSocket;
  socket.open();
  return { session, socket };
}

describe('a masked username', () => {
  it('keeps the first and last character of the local part and the domain name, and the ending', () => {
    expect(maskUsername('alex.smith@example.org')).toBe('a***h@e***e.org');
    expect(maskUsername('oops@gmail.com')).toBe('o***s@g***l.com');
    expect(maskUsername('someone@mail.example.co')).toBe('s***e@m***e.co');
  });
  it('masks a short part to its first character, and a name without @ as one part', () => {
    expect(maskUsername('ab@x.io')).toBe('a***@x***.io');
    expect(maskUsername('a@b')).toBe('a***@b***');
    expect(maskUsername('alice')).toBe('a***e');
    expect(maskUsername('+15551234567')).toBe('+***7');
    expect(maskUsername('@handle')).toBe('@***e');
    expect(maskUsername('')).toBe('');
  });
});

describe('Settings → Passwords', () => {
  const credentials = [entry('2', 'shop.test', 'bob@mail.test'), entry('1', 'example.com', 'alice@mail.test')];
  it('lists by site with the username masked, each row opening the login; never a password', () => {
    expect(sortCredentials(credentials).map(item => item.id)).toEqual(['1', '2']);
    const html = render(<PasswordList credentials={credentials} onOpen={() => {}} />);
    expect(html.indexOf('example.com')).toBeLessThan(html.indexOf('shop.test'));
    expect(html).toContain('a***e@m***l.test');
    expect(html).toContain('b***b@m***l.test');
    expect(html).not.toContain('alice');
    expect(html.match(/<button type="button"/g)).toHaveLength(2);
    expect(html).not.toMatch(/password/i);
  });
  it('opens on its title, the sentence with Add, and the list loading', () => {
    const html = render(<Passwords />);
    expect(html).toContain('Secure credentials store');
    expect(html).toContain('Securely store passwords for your agent to use.');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Add</);
    expect(html).toContain('Passwords');
    expect(html).toContain('Loading…');
    expect(html).not.toContain('aria-label="Back"');
  });
  it('titles a sub-page with a back button', () => {
    const html = render(<SettingsPageHeader title="example.com" onBack={() => {}} />);
    expect(html).toContain('aria-label="Back"');
    expect(html).toMatch(/<h2[^>]*>example.com<\/h2>/);
  });
  it('shows one login: site with Edit, the username in full, the password only as dots, and Delete', () => {
    const login = credentials[1]!;
    const html = render(
      <CredentialDetail
        entry={login}
        disabled={false}
        editing={false}
        onEdit={() => {}}
        onSaved={() => {}}
        onDelete={() => {}}
      />,
    );
    expect(html).toContain('example.com');
    expect(html).toContain('aria-label="Edit login for example.com"');
    expect(html).toContain('Login details');
    expect(html).toContain('alice@mail.test');
    expect(html).toContain('••••••••');
    expect(html).toContain('>Delete</button>');
    expect(html).not.toContain('<input');
  });
  it('edits the username and a new password in place, with Edit gone while it does', () => {
    const login = credentials[1]!;
    const html = render(
      <CredentialDetail
        entry={login}
        disabled={false}
        editing
        onEdit={() => {}}
        onSaved={() => {}}
        onDelete={() => {}}
      />,
    );
    expect(html).not.toContain('Edit login for');
    expect(html).toMatch(/<input[^>]*value="alice@mail.test"/);
    expect(html).toContain('New password');
    expect(html).toMatch(/<input[^>]*type="password"[^>]*value=""/);
    // A username alone can be saved: an empty password keeps the saved one.
    expect(html).toMatch(/<button type="submit"[^>]*>Save</);
    expect(html).toContain('Cancel');
    const empty = render(
      <EditLoginForm entry={entry('1', 'example.com', '')} onCancel={() => {}} onSaved={() => {}} />,
    );
    expect(empty).toMatch(/<button type="submit"[^>]*disabled=""[^>]*>Save</);
  });
  it('adds with URL, username and password, Add disabled until all are filled', () => {
    const html = render(<AddLoginForm onCancel={() => {}} onSaved={() => {}} />);
    for (const label of ['URL', 'Username', 'Password']) expect(html).toMatch(new RegExp(`<label[^>]*>${label}<`));
    expect(html.match(/<input/g)).toHaveLength(3);
    expect(html).toContain('aria-label="Show password"');
    expect(html).toMatch(/<button type="submit"[^>]*disabled=""[^>]*>Add</);
    expect(html).toContain('>Cancel</button>');
  });
  it('adds with site, username and password; edits the username and keeps an empty password', () => {
    const fields = { site: ' https://example.com/login ', username: ' alice ', password: 'secret' };
    expect(credentialChange(undefined, fields)).toEqual({
      site: 'https://example.com/login',
      username: 'alice',
      password: 'secret',
    });
    expect(credentialChange(undefined, { ...fields, site: '' })).toBeUndefined();
    expect(credentialChange(undefined, { ...fields, password: '' })).toBeUndefined();
    expect(credentialChange('cred_1', { ...fields, password: '' })).toEqual({ id: 'cred_1', username: 'alice' });
    expect(credentialChange('cred_1', fields)).toEqual({ id: 'cred_1', username: 'alice', password: 'secret' });
    expect(credentialChange('cred_1', { ...fields, username: ' ' })).toBeUndefined();
  });
  it('lists, adds, changes and deletes over the connection, each answered by the whole list', async () => {
    const { session, socket } = await connect();
    const settings = session.domains.settings;
    const last = () => socket.sent.at(-1) as { t: string; requestId: string };
    const answer = (list: CredentialEntry[]) =>
      socket.receive({ t: 'credentials.listing', requestId: last().requestId, credentials: list });
    const saved = [entry('cred_1', 'example.com', 'alice')];

    const listed = settings.credentials();
    expect(last()).toEqual({ t: 'credentials.list', requestId: expect.any(String) });
    answer([]);
    await expect(listed).resolves.toEqual([]);

    const added = settings.saveCredential({ site: 'example.com', username: 'alice', password: 'secret' });
    expect(last()).toEqual({
      t: 'credentials.save',
      site: 'example.com',
      username: 'alice',
      password: 'secret',
      requestId: expect.any(String),
    });
    answer(saved);
    await expect(added).resolves.toEqual(saved);

    const changed = settings.saveCredential({ id: 'cred_1', username: 'alice2' });
    expect(last()).toEqual({ t: 'credentials.save', id: 'cred_1', username: 'alice2', requestId: expect.any(String) });
    answer(saved);
    await changed;

    const deleted = settings.deleteCredential('cred_1');
    expect(last()).toEqual({ t: 'credentials.delete', id: 'cred_1', requestId: expect.any(String) });
    answer([]);
    await expect(deleted).resolves.toEqual([]);

    const refused = settings.saveCredential({ site: 'nowhere', username: 'a', password: 'b' });
    socket.receive({ t: 'error', code: 'input', requestId: last().requestId, message: 'Not a site' });
    await expect(refused).rejects.toThrow('Not a site');
    // The form shows it in place; no failure toast.
    expect(session.store.get().failure).toBeNull();
  });
  it('deletes as a settings action: no toast when the host has not built the vault, a toast when it refuses', async () => {
    const { session, socket } = await connect();
    const last = () => socket.sent.at(-1) as { t: string; requestId: string };
    const missing = settingsAction(session, session.domains.settings.deleteCredential('cred_1'));
    socket.receive({ t: 'error', code: 'unavailable', requestId: last().requestId, message: 'Not yet.' });
    await missing;
    expect(session.store.get().failure).toBeNull();

    const refused = settingsAction(session, session.domains.settings.deleteCredential('cred_1'));
    socket.receive({ t: 'error', code: 'input', requestId: last().requestId, message: 'No such login' });
    await refused;
    expect(session.store.get().failure).toMatchObject({ text: 'No such login' });
  });
});
