import { LogIn, UserPlus } from 'lucide-react';
import { type FormEvent, type ReactNode, useState } from 'react';
import { Avatar, AvatarImage } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { AuthError, type AuthStatus, login, MAX_USERNAME, MIN_PASSWORD, setupAccount } from '@/lib/auth.ts';
import { t } from '@/lib/i18n.ts';

const inputClass = 'h-10 rounded-full bg-background px-4';

/** The page before the app: the bundled avatar, a title and the form in the app's rounded secondary card. */
function AuthCard({ title, note, children }: { title: string; note: string; children: ReactNode }) {
  return (
    <main className="flex min-h-svh items-center justify-center bg-background px-4 py-10 font-sans">
      <section
        aria-label={title}
        className="flex w-full max-w-sm flex-col gap-5 rounded-[1.75rem] border bg-secondary p-6 shadow-sm"
      >
        <div className="flex flex-col items-center gap-3 text-center">
          <Avatar className="size-14">
            <AvatarImage src="/avatar.jpg" alt="" />
          </Avatar>
          <div>
            <h1 className="font-semibold text-title-3">{title}</h1>
            <p className="mt-1 text-muted-foreground text-subheadline">{note}</p>
          </div>
        </div>
        {children}
      </section>
    </main>
  );
}

function SubmitError({ error }: { error: string | null }) {
  return error ? <FieldError className="text-center">{error}</FieldError> : null;
}

/** First visit: the one account (username, password twice). The agent asks for its name in the chat later. */
function CreateAccount({ onDone, onExists }: { onDone(): void; onExists(): void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const usernameError = !username.trim() ? t('Enter a username') : null;
  const passwordError =
    password.length < MIN_PASSWORD
      ? t('The password needs at least {count} characters', { count: MIN_PASSWORD })
      : null;
  const confirmError = confirm !== password ? t('The passwords do not match') : null;
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setTouched(true);
    if (usernameError || passwordError || confirmError) return;
    setBusy(true);
    setError(null);
    try {
      await setupAccount(username.trim(), password);
      onDone();
    } catch (cause) {
      if (cause instanceof AuthError && cause.status === 409) onExists();
      else setError(cause instanceof Error ? cause.message : t('Something went wrong. Try again.'));
      setBusy(false);
    }
  };
  return (
    <AuthCard
      title={t('Create your account')}
      note={t('First visit: choose the username and password that open this page. This is asked only once.')}
    >
      <form onSubmit={submit} noValidate>
        <FieldGroup className="gap-4">
          <Field data-invalid={(touched && !!usernameError) || undefined}>
            <FieldLabel htmlFor="setup-username">{t('Username')}</FieldLabel>
            <Input
              id="setup-username"
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              autoFocus
              maxLength={MAX_USERNAME}
              value={username}
              onChange={event => setUsername(event.target.value)}
              aria-invalid={(touched && !!usernameError) || undefined}
              className={inputClass}
            />
            {touched && usernameError && <FieldError>{usernameError}</FieldError>}
          </Field>
          <Field data-invalid={(touched && !!passwordError) || undefined}>
            <FieldLabel htmlFor="setup-password">{t('Password')}</FieldLabel>
            <Input
              id="setup-password"
              type="password"
              autoComplete="new-password"
              value={password}
              onChange={event => setPassword(event.target.value)}
              aria-invalid={(touched && !!passwordError) || undefined}
              className={inputClass}
            />
            {touched && passwordError ? (
              <FieldError>{passwordError}</FieldError>
            ) : (
              <FieldDescription className="text-caption-1">
                {t('At least {count} characters', { count: MIN_PASSWORD })}
              </FieldDescription>
            )}
          </Field>
          <Field data-invalid={(touched && !!confirmError) || undefined}>
            <FieldLabel htmlFor="setup-confirm">{t('Confirm password')}</FieldLabel>
            <Input
              id="setup-confirm"
              type="password"
              autoComplete="new-password"
              value={confirm}
              onChange={event => setConfirm(event.target.value)}
              aria-invalid={(touched && !!confirmError) || undefined}
              className={inputClass}
            />
            {touched && confirmError && <FieldError>{confirmError}</FieldError>}
          </Field>
          <SubmitError error={error} />
          <Button type="submit" size="lg" className="h-10 w-full rounded-full" disabled={busy}>
            {busy ? <Spinner /> : <UserPlus />}
            {t('Create account')}
          </Button>
        </FieldGroup>
      </form>
    </AuthCard>
  );
}

function SignIn({ onDone }: { onDone(): void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!username.trim() || !password) {
      setError(t('Enter your username and password'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await login(username.trim(), password);
      onDone();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('Something went wrong. Try again.'));
      setPassword('');
      setBusy(false);
    }
  };
  return (
    <AuthCard title={t('Sign in')} note={t('Sign in to open your agent.')}>
      <form onSubmit={submit} noValidate>
        <FieldGroup className="gap-4">
          <Field>
            <FieldLabel htmlFor="login-username">{t('Username')}</FieldLabel>
            <Input
              id="login-username"
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              autoFocus
              value={username}
              onChange={event => setUsername(event.target.value)}
              className={inputClass}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="login-password">{t('Password')}</FieldLabel>
            <Input
              id="login-password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={event => setPassword(event.target.value)}
              className={inputClass}
            />
          </Field>
          <SubmitError error={error} />
          <Button type="submit" size="lg" className="h-10 w-full rounded-full" disabled={busy}>
            {busy ? <Spinner /> : <LogIn />}
            {t('Sign in')}
          </Button>
        </FieldGroup>
      </form>
    </AuthCard>
  );
}

/** Create account (no account yet) or sign in; either ends in onSignedIn, which opens the app. */
export function AuthPage({ status, onSignedIn }: { status: AuthStatus; onSignedIn(): void }) {
  const [setup, setSetup] = useState(status.setup);
  return setup ? (
    <CreateAccount onDone={onSignedIn} onExists={() => setSetup(false)} />
  ) : (
    <SignIn onDone={onSignedIn} />
  );
}
