import { MAIN } from '@mose/protocol';
import { type FormEvent, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Field, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { authStatus, changePassword, logout, MIN_PASSWORD } from '@/lib/auth.ts';
import { useAppState } from '@/lib/connection/context.ts';
import { intlLocale, t } from '@/lib/i18n.ts';
import { Row, SettingsCard, SettingsHeading } from './shared.tsx';

/** Needs the current password; every other browser and app is signed out, this one stays. */
function ChangePassword({
  open,
  onOpenChange,
  onChanged,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  onChanged(): void;
}) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nextError =
    next.length < MIN_PASSWORD ? t('The password needs at least {count} characters', { count: MIN_PASSWORD }) : null;
  const confirmError = confirm !== next ? t('The passwords do not match') : null;
  const close = (value: boolean) => {
    if (!value) {
      setCurrent('');
      setNext('');
      setConfirm('');
      setTouched(false);
      setError(null);
    }
    onOpenChange(value);
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setTouched(true);
    if (!current || nextError || confirmError) return;
    setBusy(true);
    setError(null);
    try {
      await changePassword(current, next);
      close(false);
      onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('Something went wrong. Try again.'));
    }
    setBusy(false);
  };
  const input = 'h-9 rounded-full bg-background px-4';
  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent>
        <form onSubmit={submit} noValidate className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle>{t('Change password')}</DialogTitle>
            <DialogDescription>{t('Every other browser and app will need to sign in again.')}</DialogDescription>
          </DialogHeader>
          <FieldGroup className="gap-3">
            <Field data-invalid={(touched && !current) || undefined}>
              <FieldLabel htmlFor="password-current">{t('Current password')}</FieldLabel>
              <Input
                id="password-current"
                type="password"
                autoComplete="current-password"
                autoFocus
                value={current}
                onChange={event => setCurrent(event.target.value)}
                aria-invalid={(touched && !current) || undefined}
                className={input}
              />
            </Field>
            <Field data-invalid={(touched && !!nextError) || undefined}>
              <FieldLabel htmlFor="password-new">{t('New password')}</FieldLabel>
              <Input
                id="password-new"
                type="password"
                autoComplete="new-password"
                value={next}
                onChange={event => setNext(event.target.value)}
                aria-invalid={(touched && !!nextError) || undefined}
                className={input}
              />
              {touched && nextError && <FieldError>{nextError}</FieldError>}
            </Field>
            <Field data-invalid={(touched && !!confirmError) || undefined}>
              <FieldLabel htmlFor="password-confirm">{t('Confirm password')}</FieldLabel>
              <Input
                id="password-confirm"
                type="password"
                autoComplete="new-password"
                value={confirm}
                onChange={event => setConfirm(event.target.value)}
                aria-invalid={(touched && !!confirmError) || undefined}
                className={input}
              />
              {touched && confirmError && <FieldError>{confirmError}</FieldError>}
            </Field>
            {error && <FieldError>{error}</FieldError>}
          </FieldGroup>
          <DialogFooter>
            <DialogClose render={<Button type="button" variant="outline" />}>{t('Cancel')}</DialogClose>
            <Button type="submit" disabled={busy}>
              {busy && <Spinner />}
              {t('Change password')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** This page's own sign-in: who is signed in, Sign out (back to the sign-in page), and Change password. */
function MoseLogin() {
  const [username, setUsername] = useState<string>();
  const [leaving, setLeaving] = useState(false);
  const [changing, setChanging] = useState(false);
  // Said in place under the row once the password has changed; there is no success toast.
  const [changed, setChanged] = useState(false);
  useEffect(() => {
    let live = true;
    authStatus().then(
      status => {
        if (live) setUsername(status.username);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, []);
  const logOut = async () => {
    setLeaving(true);
    await logout().catch(() => {});
    location.reload();
  };
  return (
    <>
      <SettingsHeading>Mose</SettingsHeading>
      <SettingsCard className="py-1.5">
        <Row
          label={username ? t('Signed in as {username}', { username }) : t('Signed in')}
          note={t('Your username and password open this page.')}
        >
          <Button variant="outline" size="sm" className="rounded-full" disabled={leaving} onClick={() => void logOut()}>
            {t('Sign out')}
          </Button>
        </Row>
        <Row
          label={t('Password')}
          note={
            changed
              ? t('Password changed. Other browsers and apps were signed out.')
              : t('Changing it signs out every other browser and app.')
          }
        >
          <Button variant="outline" size="sm" className="rounded-full" onClick={() => setChanging(true)}>
            {t('Change password')}
          </Button>
        </Row>
      </SettingsCard>
      <ChangePassword open={changing} onOpenChange={setChanging} onChanged={() => setChanged(true)} />
    </>
  );
}

/** The model the agent uses (chat.model; set up on the computer running Mose) and how full the main chat's context is. */
function ModelInfo() {
  const model = useAppState(state => state.model);
  const context = useAppState(state => state.conversations[MAIN]?.context);
  return (
    <>
      <SettingsHeading>{t('Model')}</SettingsHeading>
      <SettingsCard className="py-1.5">
        <Row label={t('Model')} note={t('Set on the computer running Mose.')}>
          <span className="min-w-0 truncate text-muted-foreground text-subheadline">
            {model?.model ?? t('Not set up')}
          </span>
        </Row>
        {context && (
          <Row
            label={t('Context')}
            note={t('{used} of {window} tokens', {
              used: context.used.toLocaleString(intlLocale()),
              window: context.window.toLocaleString(intlLocale()),
            })}
          >
            <span className="text-muted-foreground text-subheadline tabular-nums">{`${Math.round(context.percent)}%`}</span>
          </Row>
        )}
      </SettingsCard>
    </>
  );
}

export function AccountPage() {
  return (
    <>
      <MoseLogin />
      <ModelInfo />
    </>
  );
}
