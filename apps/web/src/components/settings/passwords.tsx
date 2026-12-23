import type { CredentialEntry } from '@mose/protocol';
import { ChevronRight, Globe } from 'lucide-react';
import { type FormEvent, useId, useState } from 'react';
import { PasswordInput } from '@/components/password-input.tsx';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { FieldError } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { useRequest } from '@/hooks/use-request.ts';
import { useSettingsAction } from '@/hooks/use-settings.ts';
import { useAppState, useServices, useSituation } from '@/lib/connection/context.ts';
import { credentialChange, maskUsername, sortCredentials } from '@/lib/credentials.ts';
import { t } from '@/lib/i18n.ts';
import {
  Row,
  SettingsCard,
  SettingsHeading,
  SettingsPageBody,
  SettingsPageHeader,
  SettingsPending,
} from './shared.tsx';

const input = 'h-9 w-[min(16rem,60%)] shrink-0 rounded-full bg-background px-4';
const masked = '••••••••';

/** The saved logins by site, each a row that opens it: site, and the username masked; never a password. */
export function PasswordList({
  credentials,
  onOpen,
}: {
  credentials: readonly CredentialEntry[];
  onOpen(entry: CredentialEntry): void;
}) {
  return (
    <>
      {sortCredentials(credentials).map(entry => (
        <button
          type="button"
          key={entry.id}
          onClick={() => onOpen(entry)}
          className="flex w-full px-4 text-left not-first:*:border-foreground/8 not-first:*:border-t hover:bg-foreground/4 focus-visible:bg-foreground/4 focus-visible:outline-none"
        >
          <span className="flex min-h-13 min-w-0 flex-1 items-center gap-3 py-2">
            <Globe className="size-4.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 leading-5">
              <span className="block truncate font-medium text-subheadline">{entry.site}</span>
              <span className="block truncate text-caption-1 text-muted-foreground">
                {maskUsername(entry.username)}
              </span>
            </span>
            <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
          </span>
        </button>
      ))}
    </>
  );
}

/** Cancel and the form's submit, under its card on the right. */
function FormActions({
  busy,
  ready,
  label,
  onCancel,
}: {
  busy: boolean;
  ready: boolean;
  label: string;
  onCancel(): void;
}) {
  return (
    <div className="mt-3 flex justify-end gap-2">
      <Button type="button" variant="secondary" className="rounded-full px-4" onClick={onCancel}>
        {t('Cancel')}
      </Button>
      <Button type="submit" className="rounded-full px-4" disabled={busy || !ready}>
        {busy && <Spinner />}
        {label}
      </Button>
    </div>
  );
}

/** Sends a change and hands the whole new list back; the host's refusal stays under the form. */
function useSave(onSaved: (credentials: CredentialEntry[]) => void) {
  const { session } = useServices();
  const offline = useSituation().blocked.actions;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async (change: ReturnType<typeof credentialChange>) => {
    if (!change || busy || offline) return;
    setBusy(true);
    setError(null);
    try {
      onSaved(await session.domains.settings.saveCredential(change));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('Sign-in not saved'));
      setBusy(false);
    }
  };
  return { busy, error, offline, save };
}

/** The Add page: one card with URL, Username and Password, then Cancel and Add. */
export function AddLoginForm({
  onCancel,
  onSaved,
}: {
  onCancel(): void;
  onSaved(credentials: CredentialEntry[]): void;
}) {
  const id = useId();
  const [site, setSite] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const { busy, error, offline, save } = useSave(onSaved);
  const change = credentialChange(undefined, { site, username, password });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void save(change);
  };
  return (
    <form onSubmit={submit} noValidate autoComplete="off" aria-label={t('Add a login')}>
      <SettingsCard className="py-1.5">
        <Row label={t('URL')} htmlFor={`${id}-site`}>
          <Input
            id={`${id}-site`}
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="off"
            autoFocus
            placeholder="example.com"
            value={site}
            maxLength={2048}
            onChange={event => setSite(event.target.value)}
            className={input}
          />
        </Row>
        <Row label={t('Username')} htmlFor={`${id}-username`}>
          <Input
            id={`${id}-username`}
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="off"
            value={username}
            maxLength={512}
            onChange={event => setUsername(event.target.value)}
            className={input}
          />
        </Row>
        <Row label={t('Password')} htmlFor={`${id}-password`}>
          <PasswordInput
            id={`${id}-password`}
            value={password}
            aria-invalid={error ? true : undefined}
            maxLength={1024}
            onChange={event => setPassword(event.target.value)}
            className="w-[min(16rem,60%)] shrink-0"
          />
        </Row>
      </SettingsCard>
      {error && <FieldError className="mt-2 px-1">{error}</FieldError>}
      <FormActions busy={busy} ready={Boolean(change) && !offline} label={t('Add')} onCancel={onCancel} />
    </form>
  );
}

/** Login details in edit: the username, and a new password or none to keep the saved one. */
export function EditLoginForm({
  entry,
  onCancel,
  onSaved,
}: {
  entry: CredentialEntry;
  onCancel(): void;
  onSaved(credentials: CredentialEntry[]): void;
}) {
  const id = useId();
  const [username, setUsername] = useState(entry.username);
  const [password, setPassword] = useState('');
  const { busy, error, offline, save } = useSave(onSaved);
  const change = credentialChange(entry.id, { site: '', username, password });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void save(change);
  };
  return (
    <form onSubmit={submit} noValidate autoComplete="off" aria-label={t('Edit login details')}>
      <SettingsCard className="py-1.5">
        <Row label={t('Username')} htmlFor={`${id}-username`}>
          <Input
            id={`${id}-username`}
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="off"
            autoFocus
            value={username}
            maxLength={512}
            onChange={event => setUsername(event.target.value)}
            className={input}
          />
        </Row>
        <Row label={t('New password')} note={t('Leave empty to keep it.')} htmlFor={`${id}-password`}>
          <PasswordInput
            id={`${id}-password`}
            value={password}
            aria-invalid={error ? true : undefined}
            maxLength={1024}
            onChange={event => setPassword(event.target.value)}
            className="w-[min(16rem,60%)] shrink-0"
          />
        </Row>
      </SettingsCard>
      {error && <FieldError className="mt-2 px-1">{error}</FieldError>}
      <FormActions busy={busy} ready={Boolean(change) && !offline} label={t('Save')} onCancel={onCancel} />
    </form>
  );
}

/** The login details as saved: the username in full, the password only as dots. */
function LoginDetails({ entry }: { entry: CredentialEntry }) {
  return (
    <SettingsCard className="py-1.5">
      <Row label={t('Username')}>
        <span className="min-w-0 max-w-[65%] truncate text-right text-subheadline" title={entry.username}>
          {entry.username}
        </span>
      </Row>
      <Row label={t('Password')}>
        <span className="shrink-0 text-muted-foreground text-subheadline tracking-widest">
          <span aria-hidden="true">{masked}</span>
          <span className="sr-only">{t('Hidden')}</span>
        </span>
      </Row>
    </SettingsCard>
  );
}

/**
 * One saved login: its site with Edit, the login details (the username in full, the password only as dots), and
 * Delete. Edit turns the details into a form in place.
 */
export function CredentialDetail({
  entry,
  disabled,
  editing,
  onEdit,
  onSaved,
  onDelete,
}: {
  entry: CredentialEntry;
  disabled: boolean;
  editing: boolean;
  onEdit(editing: boolean): void;
  onSaved(credentials: CredentialEntry[]): void;
  onDelete(): void;
}) {
  return (
    <>
      <SettingsCard className="py-1.5">
        <Row icon={<Globe />} label={<span className="wrap-anywhere font-medium">{entry.site}</span>}>
          {!editing && (
            <Button
              variant="link"
              size="sm"
              className="h-auto shrink-0 px-1 text-primary"
              aria-label={t('Edit login for {site}', { site: entry.site })}
              disabled={disabled}
              onClick={() => onEdit(true)}
            >
              {t('Edit')}
            </Button>
          )}
        </Row>
      </SettingsCard>
      <SettingsHeading>{t('Login details')}</SettingsHeading>
      {editing ? (
        <EditLoginForm entry={entry} onCancel={() => onEdit(false)} onSaved={onSaved} />
      ) : (
        <LoginDetails entry={entry} />
      )}
      <SettingsCard className="mt-6 overflow-hidden p-0">
        <button
          type="button"
          disabled={disabled}
          onClick={onDelete}
          className="flex min-h-11 w-full items-center px-4 text-left text-destructive text-subheadline hover:bg-foreground/4 focus-visible:bg-foreground/4 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50"
        >
          {t('Delete')}
        </button>
      </SettingsCard>
    </>
  );
}

/** Asks before a login is deleted. The entry stays while the confirm closes, so its words do not empty. Delete is off
 * while actions are blocked (offline). */
function ConfirmDelete({
  entry,
  open,
  disabled,
  onOpenChange,
  onDelete,
}: {
  entry: CredentialEntry | null;
  open: boolean;
  disabled: boolean;
  onOpenChange(open: boolean): void;
  onDelete(entry: CredentialEntry): void;
}) {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t('Delete the login for {site}?', { site: entry?.site ?? '' })}</AlertDialogTitle>
          <AlertDialogDescription>
            {t('The agent will no longer sign in as {username}.', { username: entry?.username ?? '' })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t('Cancel')}</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={disabled}
            onClick={() => entry && !disabled && onDelete(entry)}
          >
            {t('Delete')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** The list page: the sentence with Add, then the saved logins (or why there are none to show). */
function LoginList({
  list,
  disabled,
  onRetry,
  onAdd,
  onOpen,
}: {
  list: { data?: CredentialEntry[] | undefined; error?: string | undefined; unavailable?: boolean | undefined };
  disabled: boolean;
  onRetry(): void;
  onAdd(): void;
  onOpen(entry: CredentialEntry): void;
}) {
  if (list.unavailable) return <SettingsPending unavailable onRetry={onRetry} />;
  const credentials = list.data ?? [];
  return (
    <>
      <div className="flex items-center justify-between gap-3 px-1">
        <p className="text-subheadline">{t('Securely store passwords for your agent to use.')}</p>
        <Button
          size="sm"
          className="shrink-0 rounded-full px-3"
          disabled={disabled || list.data === undefined}
          onClick={onAdd}
        >
          {t('Add')}
        </Button>
      </div>
      <SettingsHeading>{t('Passwords')}</SettingsHeading>
      {list.data === undefined ? (
        <SettingsCard className="py-1.5">
          <Row label={list.error ? list.error : t('Loading…')}>
            {list.error && (
              <Button variant="ghost" size="sm" onClick={onRetry}>
                {t('Retry')}
              </Button>
            )}
          </Row>
        </SettingsCard>
      ) : credentials.length === 0 ? (
        <SettingsCard className="py-1.5">
          <Row label={<span className="text-muted-foreground">{t('No saved passwords yet')}</span>} />
        </SettingsCard>
      ) : (
        <SettingsCard className="overflow-hidden px-0 py-1">
          <PasswordList credentials={credentials} onOpen={onOpen} />
        </SettingsCard>
      )}
    </>
  );
}

type View = { at: 'list' } | { at: 'login'; id: string; editing: boolean } | { at: 'add' };

/**
 * Settings → Passwords: the logins the agent may use, like a password manager but write-only. The list is asked for
 * when the page opens; every change answers with the whole new list. A login and Add open in place, as sub-pages with
 * a back button; the page renders its own title for that.
 */
export function Passwords() {
  const { session } = useServices();
  const open = useAppState(state => state.link === 'open');
  const offline = useSituation().blocked.actions;
  const settings = session.domains.settings;
  const [list, setList, retry] = useRequest(open ? () => settings.credentials() : undefined, [session, open]);
  const [view, setView] = useState<View>({ at: 'list' });
  const [deleting, setDeleting] = useState<CredentialEntry | null>(null);
  const [confirming, setConfirming] = useState(false);
  // A login that is gone (deleted, or no longer in a fresh list) falls back to the list.
  const opened = view.at === 'login' ? list.data?.find(entry => entry.id === view.id) : undefined;
  const back = () => setView({ at: 'list' });
  const saved = (next: CredentialEntry[]) => {
    setList({ data: next });
    setView(current => (current.at === 'login' ? { ...current, editing: false } : { at: 'list' }));
  };
  // A refusal is the failure toast; a host without the vault marks the domain instead (no toast).
  const act = useSettingsAction();
  const remove = (entry: CredentialEntry) => {
    setConfirming(false);
    act(
      settings.deleteCredential(entry.id).then(next => {
        setList({ data: next });
        back();
      }),
    );
  };
  const title = opened ? <span className="wrap-anywhere">{opened.site}</span> : t('Secure credentials store');
  return (
    <>
      <SettingsPageHeader title={title} onBack={opened || view.at === 'add' ? back : undefined} />
      <SettingsPageBody>
        {view.at === 'login' && opened ? (
          <CredentialDetail
            entry={opened}
            disabled={offline}
            editing={view.editing}
            onEdit={editing => setView({ at: 'login', id: opened.id, editing })}
            onSaved={saved}
            onDelete={() => {
              setDeleting(opened);
              setConfirming(true);
            }}
          />
        ) : view.at === 'add' ? (
          <AddLoginForm onCancel={back} onSaved={saved} />
        ) : (
          <LoginList
            list={list}
            disabled={offline}
            onRetry={retry}
            onAdd={() => setView({ at: 'add' })}
            onOpen={entry => setView({ at: 'login', id: entry.id, editing: false })}
          />
        )}
      </SettingsPageBody>
      <ConfirmDelete
        entry={deleting}
        open={confirming}
        disabled={offline}
        onOpenChange={setConfirming}
        onDelete={remove}
      />
    </>
  );
}
