// Settings → AI services → ChatGPT: the sign-in panel in each state (from the host's chatgpt.state, never a token), Add
// service on the ChatGPT preset (a sign-in, no address or key fields), and the sign-in's messages over the connection.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ChatGptSignIn, chatgptAccountLabel, chatgptErrorText } from '@/components/chatgpt-sign-in.tsx';
import { NewService } from '@/components/settings/add-service.tsx';
import { AppContext } from '@/lib/connection/context.ts';
import { type AppState, Session } from '@/lib/connection/session.ts';
import { keyField, serviceAddOf } from '@/lib/services.ts';
import { planLabel } from '@/lib/usage.ts';
import { type FakeSocket, fakeTransport, settle } from './helpers.tsx';

function render(node: ReactNode, patch: Partial<AppState> = {}) {
  const session = new Session(fakeTransport().transport);
  session.store.set(state => ({ ...state, link: 'open', ...patch }));
  return renderToStaticMarkup(<AppContext value={{ session }}>{node}</AppContext>);
}

describe('the ChatGPT sign-in panel', () => {
  it('offers to sign in, with why the last one failed', () => {
    const html = render(<ChatGptSignIn state={{ error: 'timeout' }} />);
    expect(html).toContain('Sign in with ChatGPT');
    expect(html).toContain('The sign-in took too long. Try again.');
  });

  it('shows the page to finish on and where to paste the address while one is under way', () => {
    const html = render(
      <ChatGptSignIn state={{ signIn: { url: 'https://auth.openai.com/oauth/authorize?x=1', listening: false } }} />,
    );
    expect(html).toContain('href="https://auth.openai.com/oauth/authorize?x=1"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('When the tab ends on a page that does not load');
    expect(html).toContain('Cancel sign-in');
  });

  it('offers a code instead, and says what to turn on in ChatGPT first', () => {
    const html = render(<ChatGptSignIn state={{}} />);
    expect(html).toContain('Use a code instead');
    expect(html).toContain('device code sign-in');
  });

  it('shows the code to enter and the page to enter it on during a sign-in with a code', () => {
    const verifyUrl = 'https://auth.openai.com/codex/device';
    const html = render(
      <ChatGptSignIn state={{ signIn: { url: verifyUrl, listening: false, userCode: 'ABCD-1234', verifyUrl } }} />,
    );
    expect(html).toContain('ABCD-1234');
    expect(html).toContain(`href="${verifyUrl}"`);
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('Security');
    expect(html).toContain('Copy');
    expect(html).toContain('Cancel sign-in');
    expect(html).not.toContain('Address after signing in');
  });

  it('shows who is signed in, and Sign out', () => {
    const html = render(<ChatGptSignIn state={{ account: { email: 'ada@example.com', planType: 'plus' } }} />);
    expect(html).toContain('Signed in to ChatGPT');
    expect(html).toContain('ada@example.com · Plus');
    expect(html).toContain('Sign out');
  });

  it('words plans and failures', () => {
    expect(planLabel('pro')).toBe('Pro');
    expect(planLabel('business_plus')).toBe('Business plus');
    expect(chatgptAccountLabel({ planType: 'team' })).toBe('Team');
    expect(planLabel('prolite')).toBe('Pro Lite');
    expect(chatgptErrorText('something-new')).toBe("The sign-in didn't finish. Try again.");
    expect(chatgptErrorText('device-unavailable')).toContain('sign-in code');
  });
});

describe('adding ChatGPT', () => {
  const add = (patch: Partial<AppState> = {}) =>
    render(<NewService preset="chatgpt" onCancel={() => {}} onAdded={() => {}} />, patch);

  it('asks for a sign-in instead of an address and a key', () => {
    const html = add();
    expect(html).toContain('Sign in with ChatGPT');
    expect(html).not.toContain('Service address');
    expect(html).not.toContain('placeholder="API key"');
  });

  it('shows who signed in once the sign-in is done', () => {
    expect(add({ chatgpt: { state: { account: { planType: 'plus' } } } })).toContain('Signed in to ChatGPT');
  });

  it('never sends a key for it', () => {
    expect(keyField('chatgpt')).toBe('none');
    expect(serviceAddOf({ preset: 'chatgpt', baseUrl: 'x', apiKey: 'sk-typed-before', can: [] })).not.toHaveProperty(
      'apiKey',
    );
  });
});

describe('the ChatGPT sign-in over the connection', () => {
  it('starts, pastes and signs out, and keeps what the host pushes', async () => {
    const { transport, sockets } = fakeTransport();
    const session = new Session(transport);
    session.start();
    await settle();
    const socket = sockets[0]! as FakeSocket;
    socket.open();
    const last = () => socket.sent.at(-1) as { t: string; requestId: string };
    const chatgpt = session.domains.chatgpt;

    const started = chatgpt.signIn();
    expect(last()).toMatchObject({ t: 'chatgpt.signIn' });
    const signIn = { url: 'https://auth.openai.com/oauth/authorize', listening: true };
    socket.receive({ t: 'chatgpt.state', requestId: last().requestId, signIn });
    await expect(started).resolves.toEqual({ signIn });
    expect(session.store.get().chatgpt.state).toEqual({ signIn });

    const pasted = chatgpt.paste('  ?code=a&state=b ');
    expect(last()).toMatchObject({ t: 'chatgpt.paste', url: '?code=a&state=b' });
    socket.receive({ t: 'chatgpt.state', requestId: last().requestId, account: { planType: 'plus' } });
    await expect(pasted).resolves.toEqual({ account: { planType: 'plus' } });

    socket.receive({ t: 'chatgpt.state', error: 'expired' });
    expect(session.store.get().chatgpt.state).toEqual({ error: 'expired' });

    const device = chatgpt.signIn('device');
    expect(last()).toMatchObject({ t: 'chatgpt.signIn', method: 'device' });
    const coded = { url: 'https://auth.openai.com/codex/device', listening: false, userCode: 'ABCD-1234' };
    socket.receive({ t: 'chatgpt.state', requestId: last().requestId, signIn: coded });
    await expect(device).resolves.toEqual({ signIn: coded });

    const out = chatgpt.signOut();
    expect(last()).toMatchObject({ t: 'chatgpt.signOut' });
    socket.receive({ t: 'chatgpt.state', requestId: last().requestId });
    await expect(out).resolves.toEqual({});
  });
});
