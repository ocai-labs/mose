// The Browser panel's title bar copies the page's address, and a page's JavaScript dialog (alert, confirm, …) waits
// under the browser for the user who holds it: Confirm or Cancel go to the host as browser.dialog.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { BrowserPanel } from '@/components/browser-panel.tsx';
import { AppContext } from '@/lib/connection/context.ts';
import { type AppState, Session } from '@/lib/connection/session.ts';
import { type FakeSocket, fakeTransport, settle } from './helpers.tsx';

// The live screen needs a DOM (noVNC); a server render shows the panel around it.
vi.mock('@/components/browser-view.tsx', () => ({ BrowserView: () => null }));

function render(node: ReactNode, patch: Partial<AppState> = {}) {
  const session = new Session(fakeTransport().transport);
  session.store.set(state => ({ ...state, link: 'open', ...patch }));
  return renderToStaticMarkup(<AppContext value={{ session }}>{node}</AppContext>);
}

const page = {
  url: 'https://example.com/form',
  title: 'Form',
  dialog: { type: 'confirm', message: 'Leave this page?' },
};

describe('the Browser panel', () => {
  it('shows the page dialog with Confirm and Cancel, usable only while the user holds the browser', () => {
    const held = render(<BrowserPanel onClose={() => {}} />, { holder: 'user', browser: page });
    expect(held).toContain('role="alertdialog"');
    expect(held).toContain('Page dialog · confirm: Leave this page?');
    expect(held).toMatch(/<button[^>]*>Confirm<\/button>/);
    expect(held).not.toMatch(/<button[^>]*disabled=""[^>]*>Confirm/);
    const agent = render(<BrowserPanel onClose={() => {}} />, { holder: 'agent', browser: page });
    expect(agent).toMatch(/<button[^>]*disabled=""[^>]*>Confirm/);
    const none = render(<BrowserPanel onClose={() => {}} />, { holder: 'user', browser: { url: page.url } });
    expect(none).not.toContain('alertdialog');
  });

  it('offers Copy page link only while a page is open', () => {
    expect(render(<BrowserPanel onClose={() => {}} />, { browser: page })).toContain('aria-label="Copy page link"');
    expect(render(<BrowserPanel onClose={() => {}} />, { browser: { url: '' } })).not.toContain('Copy page link');
    expect(render(<BrowserPanel onClose={() => {}} />)).not.toContain('Copy page link');
  });

  it('keeps the page from browser.state, forgets it offline, and sends the answer', async () => {
    const { transport, sockets } = fakeTransport();
    const session = new Session(transport);
    session.start();
    await settle();
    const socket = sockets[0]! as FakeSocket;
    socket.open();
    socket.receive({ t: 'browser.state', connected: true, textFocus: false, ...page });
    expect(session.store.get().browser).toEqual(page);
    session.answerDialog(false);
    expect(socket.sent.at(-1)).toEqual({ t: 'browser.dialog', accept: false });
    socket.receive({ t: 'browser.state', connected: true, textFocus: false, url: page.url });
    expect(session.store.get().browser?.dialog).toBeUndefined();
    socket.drop();
    expect(session.store.get().browser).toBeUndefined();
  });
});
