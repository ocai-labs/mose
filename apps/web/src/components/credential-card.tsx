import type { CredentialAnswer } from '@mose/protocol';
import { CircleCheck, LockKeyhole } from 'lucide-react';
import { type FormEvent, useId, useState } from 'react';
import { PasswordInput } from '@/components/password-input.tsx';
import { CardNotConnected } from '@/components/question-card.tsx';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Field, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { useServices, useSituation, useUnavailable } from '@/lib/connection/context.ts';
import { isUnavailable } from '@/lib/connection/domain.ts';
import { t } from '@/lib/i18n.ts';
import {
  type CredentialItem,
  canSaveCredential,
  cardBubble,
  credentialAnswer,
  credentialCardText,
  credentialTitle,
} from '@/lib/requests.ts';
import { cn } from '@/lib/utils';

/** The answer on its way, or null. */
type Busy = CredentialAnswer['action'] | null;

/**
 * The agent asks for a site's sign-in: the Secure Store card, a tile, one line and a button. While pending, the button
 * opens the sign-in dialog; once answered, it stays as a disabled record of the answer. The answer on its way is kept
 * here, not in the dialog, so closing and opening the dialog again meanwhile cannot send a second one.
 */
export function CredentialCard({ item, conversation }: { item: CredentialItem; conversation: string }) {
  // Nothing that needs the computer can work: the card waits, and the status line under the agent's name says why.
  const offline = useSituation().blocked.actions;
  // The host has not built request cards yet: the card says so instead of a failure.
  const unavailable = useUnavailable('requests');
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<Busy>(null);
  const pending = item.status === 'pending';
  const saved = item.status === 'saved';
  const { line, button } = credentialCardText(item);
  return (
    <div className={cn(cardBubble, 'flex w-[min(85%,24rem)] flex-col gap-3 p-3')}>
      <div className="flex min-w-0 items-center gap-3">
        <span
          className={cn(
            'grid size-11 shrink-0 place-items-center rounded-xl bg-background [&_svg]:size-5',
            saved ? 'text-success' : 'text-muted-foreground',
          )}
        >
          {saved ? <CircleCheck /> : <LockKeyhole />}
        </span>
        <div className="min-w-0 leading-5">
          <div className="font-medium">{t('Secure Store')}</div>
          <div className="truncate text-muted-foreground text-subheadline" title={line}>
            {line}
          </div>
        </div>
      </div>
      <Button
        className={cn('h-10 w-full rounded-full', !pending && 'bg-foreground/10 text-foreground disabled:opacity-100')}
        disabled={!pending || offline}
        onClick={() => setOpen(true)}
      >
        {button}
      </Button>
      {pending && unavailable && <CardNotConnected />}
      <Dialog open={open && pending} onOpenChange={setOpen}>
        <DialogContent>
          <CredentialDialogForm
            item={item}
            conversation={conversation}
            busy={busy}
            onBusy={setBusy}
            onDone={() => setOpen(false)}
          />
        </DialogContent>
      </Dialog>
    </div>
  );
}

/**
 * The sign-in dialog's form: username (prefilled), password, Save; or the user signs in on the desktop, or not now.
 * It mounts fresh on each open. The password stays in its state until it is sent, and is cleared then. A host that
 * has not built request cards closes it: the card then says so. busy (the answer on its way) is the card's.
 */
export function CredentialDialogForm({
  item,
  conversation,
  busy,
  onBusy,
  onDone,
}: {
  item: CredentialItem;
  conversation: string;
  busy: Busy;
  onBusy(busy: Busy): void;
  onDone(): void;
}) {
  const { session } = useServices();
  const id = useId();
  const offline = useSituation().blocked.actions;
  const [username, setUsername] = useState(item.username ?? '');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const ready = canSaveCredential(username, password);
  const disabled = Boolean(busy) || offline;
  const answer = async (action: CredentialAnswer['action']) => {
    if (disabled || (action === 'save' && !ready)) return;
    const message = credentialAnswer(action, username, password);
    setPassword('');
    onBusy(action);
    setError(null);
    try {
      await session.domains.requests.answerCredential(conversation, item.id, message);
      onDone();
    } catch (cause) {
      if (isUnavailable(cause)) onDone();
      else setError(cause instanceof Error ? cause.message : t('Sign-in not saved'));
    } finally {
      onBusy(null);
    }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void answer('save');
  };
  return (
    <form className="flex flex-col gap-4" autoComplete="off" noValidate onSubmit={submit}>
      <DialogHeader>
        <DialogTitle className="wrap-anywhere">{credentialTitle(item)}</DialogTitle>
        <DialogDescription>{t('Stored encrypted. The agent never sees the password.')}</DialogDescription>
      </DialogHeader>
      <FieldGroup className="gap-3">
        <Field>
          <FieldLabel htmlFor={`${id}-username`}>{t('Username')}</FieldLabel>
          <Input
            id={`${id}-username`}
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="off"
            autoFocus={!item.username}
            disabled={disabled}
            value={username}
            maxLength={512}
            onChange={event => setUsername(event.target.value)}
            className="h-9 rounded-full bg-background px-4"
          />
        </Field>
        <Field data-invalid={error ? true : undefined}>
          <FieldLabel htmlFor={`${id}-password`}>{item.credentialId ? t('New password') : t('Password')}</FieldLabel>
          <PasswordInput
            id={`${id}-password`}
            autoFocus={Boolean(item.username)}
            disabled={disabled}
            value={password}
            aria-invalid={error ? true : undefined}
            maxLength={1024}
            onChange={event => setPassword(event.target.value)}
          />
          {error && <FieldError>{error}</FieldError>}
        </Field>
      </FieldGroup>
      <DialogFooter>
        <Button type="button" variant="ghost" disabled={disabled} onClick={() => void answer('decline')}>
          {busy === 'decline' && <Spinner />}
          {t('Not now')}
        </Button>
        <Button type="button" variant="outline" disabled={disabled} onClick={() => void answer('self')}>
          {busy === 'self' && <Spinner />}
          {t("I'll sign in myself")}
        </Button>
        <Button type="submit" disabled={disabled || !ready}>
          {busy === 'save' && <Spinner />}
          {t('Save')}
        </Button>
      </DialogFooter>
    </form>
  );
}
