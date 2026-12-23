import { CSPProvider } from '@base-ui/react/csp-provider';
import { type ReactNode, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthPage } from '@/components/auth-page.tsx';
import { type AuthStatus, authStatus } from '@/lib/auth.ts';
import { AppContext } from '@/lib/connection/context.ts';
import { Session } from '@/lib/connection/session.ts';
import { Transport } from '@/lib/connection/transport.ts';
import { BrowserScreen } from '@/lib/connection/vnc.ts';
import { startTheme } from '@/lib/theme.ts';
import { App } from './app.tsx';
import './index.css';

startTheme();

const root = createRoot(document.getElementById('root')!);
const render = (node: ReactNode) =>
  root.render(
    <StrictMode>
      <CSPProvider disableStyleElements>{node}</CSPProvider>
    </StrictMode>,
  );

let screen: BrowserScreen | undefined;

/** Signed in: the app, over the websocket the session cookie opens. A session that ends goes back to sign-in. */
function openApp() {
  const session = new Session(new Transport({ onSignedOut: () => void start() }));
  screen ??= new BrowserScreen();
  session.start();
  render(
    <AppContext value={{ session, screen }}>
      <App />
    </AppContext>,
  );
}

/** Create account (first visit) or sign in, then the app; retried while the host does not answer. */
async function start() {
  let status: AuthStatus | undefined;
  while (!status) {
    try {
      status = await authStatus();
    } catch {
      await new Promise(next => setTimeout(next, 2000));
    }
  }
  if (status.signedIn) openApp();
  else render(<AuthPage status={status} onSignedIn={openApp} />);
}
void start();
