// Settings → AI services → ChatGPT: the sign-in the `chatgpt` service runs on. In the browser (OpenAI's page in a new tab,
// coming back to the host or its address pasted here), or with a code (shown here, entered on OpenAI's page, for a
// host the browser cannot come back to); the host's chatgpt.state says when either finished.
import type { ChatGptState } from '@mose/protocol';
import { Check, Copy, ExternalLink } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { useCopy } from '@/components/settings/devices.tsx';
import { Button } from '@/components/ui/button';
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { useAppState, useServices, useSituation } from '@/lib/connection/context.ts';
import { t } from '@/lib/i18n.ts';
import { planLabel } from '@/lib/usage.ts';

/** The account in one line: "ada@example.com · Plus". */
export function chatgptAccountLabel(account: NonNullable<ChatGptState['account']>): string {
  return [account.email, account.planType && planLabel(account.planType)].filter(Boolean).join(' · ');
}

/** Why the last sign-in did not finish, in words. */
export function chatgptErrorText(code: string): string {
  switch (code) {
    case 'denied':
      return t('The sign-in was cancelled.');
    case 'expired':
      return t('The ChatGPT sign-in has ended. Sign in again.');
    case 'timeout':
      return t('The sign-in took too long. Try again.');
    case 'network':
      return t("Mose couldn't reach OpenAI. Try again.");
    case 'no-account':
      return t('This sign-in has no ChatGPT account.');
    case 'device-unavailable':
      return t("OpenAI didn't give a sign-in code. Try again, or sign in in the browser.");
    default:
      return t("The sign-in didn't finish. Try again.");
  }
}

/** The ChatGPT sign-in's state, asked for once when shown; the host pushes every change after that. */
export function useChatGpt(): ChatGptState | undefined {
  const { session } = useServices();
  const open = useAppState(state => state.link === 'open');
  useEffect(() => {
    if (open) session.domains.chatgpt.get().catch(() => {});
  }, [session, open]);
  return useAppState(state => state.chatgpt.state);
}

/**
 * Opens a tab now, while the click still counts as the user's (a tab opened after an answer is blocked), and points
 * it at the sign-in page once the host gives its address. The tab gets no handle on this page.
 */
async function signInTab(start: () => Promise<ChatGptState>): Promise<void> {
  const tab = window.open('about:blank', '_blank');
  if (tab) tab.opener = null;
  try {
    const url = (await start()).signIn?.url;
    if (tab && url) tab.location.href = url;
    else tab?.close();
  } catch (error) {
    tab?.close();
    throw error;
  }
}

/** A cancel button for a sign-in under way. */
function CancelSignIn() {
  const { session } = useServices();
  return (
    <div>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="rounded-full"
        onClick={() => void session.domains.chatgpt.cancel().catch(() => {})}
      >
        {t('Cancel sign-in')}
      </Button>
    </div>
  );
}

/** A sign-in with a code under way: what to turn on in ChatGPT first, the code (copyable) and the page to enter it
 * on. Nothing is sent from here: the host polls OpenAI and its chatgpt.state says when the code was entered. */
function DeviceSignInUnderWay({ userCode, verifyUrl }: { userCode: string; verifyUrl: string }) {
  const [copied, copy] = useCopy();
  return (
    <div className="flex flex-col gap-3">
      <ol className="list-decimal space-y-1 pl-5 text-subheadline">
        <li>{t("In ChatGPT's settings, under Security, turn on device code sign-in for Codex.")}</li>
        <li>
          {t('Open this page, sign in, and enter the code:')}{' '}
          <a href={verifyUrl} target="_blank" rel="noopener noreferrer" className="break-all underline">
            {verifyUrl}
            <ExternalLink className="ml-1 inline size-3.5" aria-hidden />
          </a>
        </li>
      </ol>
      <div className="flex items-center gap-2">
        <code className="select-all rounded-lg bg-background px-3 py-1.5 font-mono text-title-3 tracking-widest">
          {userCode}
        </code>
        <Button type="button" variant="outline" size="sm" className="rounded-full" onClick={() => void copy(userCode)}>
          {copied ? <Check /> : <Copy />}
          {copied ? t('Copied') : t('Copy')}
        </Button>
      </div>
      <p className="flex items-center gap-2 text-caption-1 text-muted-foreground">
        <Spinner />
        {t('Waiting for the code to be entered. This updates by itself.')}
      </p>
      <CancelSignIn />
    </div>
  );
}

/** Under way: the page to finish on, and where to paste the address it ends on. It may sit inside another form, so it
 * is no form of its own: Enter in its field finishes the sign-in, not that form. */
function SignInUnderWay({ signIn }: { signIn: NonNullable<ChatGptState['signIn']> }) {
  if (signIn.userCode)
    return <DeviceSignInUnderWay userCode={signIn.userCode} verifyUrl={signIn.verifyUrl ?? signIn.url} />;
  return <BrowserSignInUnderWay signIn={signIn} />;
}

function BrowserSignInUnderWay({ signIn }: { signIn: NonNullable<ChatGptState['signIn']> }) {
  const id = useId();
  const { session } = useServices();
  const [address, setAddress] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (!address.trim()) return setError(t('Paste the address the sign-in tab ended on.'));
    setBusy(true);
    try {
      await session.domains.chatgpt.paste(address);
      setAddress('');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t("The sign-in didn't finish. Try again."));
    }
    setBusy(false);
  };
  return (
    <div className="flex flex-col gap-3">
      <p className="text-subheadline">
        {t('Finish signing in on the tab that opened.')}{' '}
        <a
          href={signIn.url}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 underline"
        >
          {t('Open the sign-in page')}
          <ExternalLink className="size-3.5" aria-hidden />
        </a>
      </p>
      <Field>
        <FieldLabel htmlFor={`${id}-paste`}>{t('Address after signing in')}</FieldLabel>
        <div className="flex gap-2">
          <Input
            id={`${id}-paste`}
            spellCheck={false}
            autoComplete="off"
            placeholder="http://localhost:1455/auth/callback?code=…"
            value={address}
            onChange={event => {
              setAddress(event.target.value);
              setError('');
            }}
            onKeyDown={event => {
              if (event.key !== 'Enter') return;
              event.preventDefault();
              void submit();
            }}
            className="h-9 rounded-full bg-background px-4 font-mono"
          />
          <Button type="button" className="rounded-full" disabled={busy} onClick={() => void submit()}>
            {busy && <Spinner />}
            {t('Finish')}
          </Button>
        </div>
        <FieldDescription className="text-caption-1">
          {signIn.listening
            ? t('If the tab ends on a page that does not load, copy its address and paste it here.')
            : t('When the tab ends on a page that does not load, copy its address and paste it here.')}
        </FieldDescription>
        {error && <FieldError>{error}</FieldError>}
      </Field>
      <CancelSignIn />
    </div>
  );
}

/**
 * The ChatGPT account the `chatgpt` service runs on: sign in (OpenAI's page in a new tab, the browser coming back to
 * the host by itself or its address pasted here; or a code entered on OpenAI's page), who is signed in, and sign out.
 */
export function ChatGptSignIn({ state }: { state: ChatGptState | undefined }) {
  const { session } = useServices();
  const offline = useSituation().blocked.actions;
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const chatgpt = session.domains.chatgpt;
  if (state?.account)
    return (
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-subheadline">{t('Signed in to ChatGPT')}</p>
          <p className="truncate text-caption-1 text-muted-foreground">{chatgptAccountLabel(state.account)}</p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="shrink-0 rounded-full"
          disabled={offline}
          onClick={() => void chatgpt.signOut().catch(() => {})}
        >
          {t('Sign out')}
        </Button>
      </div>
    );
  if (state?.signIn) return <SignInUnderWay signIn={state.signIn} />;
  const start = async (method: 'browser' | 'device') => {
    setError('');
    setBusy(true);
    try {
      if (method === 'device') await chatgpt.signIn('device');
      else await signInTab(() => chatgpt.signIn());
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t("The sign-in didn't finish. Try again."));
    }
    setBusy(false);
  };
  const shown = error || (state?.error ? chatgptErrorText(state.error) : '');
  return (
    <div className="flex flex-col gap-2">
      <p className="text-caption-1 text-muted-foreground">
        {t('Use the models your ChatGPT plan includes. Sign in with the ChatGPT account that has the plan.')}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" className="rounded-full" disabled={offline || busy} onClick={() => void start('browser')}>
          {busy && <Spinner />}
          {t('Sign in with ChatGPT')}
        </Button>
        <Button
          type="button"
          variant="ghost"
          className="rounded-full"
          disabled={offline || busy}
          onClick={() => void start('device')}
        >
          {t('Use a code instead')}
        </Button>
      </div>
      <p className="text-caption-1 text-muted-foreground">
        {t(
          "A code works when this browser can't come back to the computer running Mose. Turn on device code sign-in in ChatGPT's security settings first.",
        )}
      </p>
      {shown && <FieldError>{shown}</FieldError>}
    </div>
  );
}
