// Settings → AI services → a service: how it is connected (with Change key or the ChatGPT sign-in, and Remove), the
// ChatGPT plan's limits, the uses that pick it, and for ChatGPT what its dictation does with a recording.
import { CAPABILITIES, type Capability, type ServiceSummary, servicePresetOf, type Use } from '@mose/protocol';
import { type FormEvent, useId, useState } from 'react';
import { ChatGptSignIn, chatgptAccountLabel, useChatGpt } from '@/components/chatgpt-sign-in.tsx';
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
import { Checkbox } from '@/components/ui/checkbox';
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
import { Label } from '@/components/ui/label';
import { Spinner } from '@/components/ui/spinner';
import { useRequest } from '@/hooks/use-request.ts';
import { useSettingsAction } from '@/hooks/use-settings.ts';
import { useAppState, useServices, useSituation } from '@/lib/connection/context.ts';
import { modelsKey, type ServicesState, type ServiceUpdate } from '@/lib/connection/services.ts';
import { t } from '@/lib/i18n.ts';
import {
  CAPABILITY_LABELS,
  keyNote,
  modelLabel,
  normalAddress,
  serviceAddressOk,
  serviceKind,
  serviceLabel,
  USE_LABELS,
  usesOn,
} from '@/lib/services.ts';
import type { ModelLists } from './ai-services.tsx';
import { Row, SettingsCard, SettingsHeading } from './shared.tsx';
import { PlanLimitsCard } from './usage.tsx';

const field = 'h-9 rounded-full bg-background px-4';

/** What Remove's confirm says will happen: the uses left with nothing picked, and for ChatGPT the sign-out. */
export function removeWarning(service: ServiceSummary, uses: readonly Use[]): string[] {
  const lines = uses.length
    ? [t('These will have nothing picked: {uses}.', { uses: uses.map(use => USE_LABELS[use]).join(', ') })]
    : [t('Nothing uses it now.')];
  if (uses.includes('chat')) lines.push(t('The agent stops until you pick another chat model.'));
  if (uses.includes('stt')) lines.push(t('The microphone in the message field stops working until you pick another.'));
  if (serviceKind(service) === 'account') lines.push(t('This also signs out of ChatGPT.'));
  return lines;
}

/** Asks before a service goes, naming the uses it leaves empty. */
function ConfirmRemove({
  service,
  uses,
  open,
  onOpenChange,
  onRemove,
}: {
  service: ServiceSummary;
  uses: readonly Use[];
  open: boolean;
  onOpenChange(open: boolean): void;
  onRemove(): void;
}) {
  const offline = useSituation().blocked.actions;
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t('Remove {service}?', { service: serviceLabel(service) })}</AlertDialogTitle>
          <AlertDialogDescription>{removeWarning(service, uses).join(' ')}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t('Cancel')}</AlertDialogCancel>
          <AlertDialogAction variant="destructive" disabled={offline} onClick={() => !offline && onRemove()}>
            {t('Remove')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** The change a key or address dialog sends: the new key (none: keep the saved one, which stays only at the saved
 * address), the address when it changed, and for custom what it can do. */
export function serviceUpdateOf(
  service: ServiceSummary,
  fields: { baseUrl: string; apiKey: string; can: Capability[] },
): ServiceUpdate {
  const baseUrl = normalAddress(fields.baseUrl);
  const apiKey = fields.apiKey.trim() || undefined;
  return {
    id: service.id,
    ...(baseUrl !== normalAddress(service.baseUrl) ? { baseUrl } : {}),
    ...(apiKey ? { apiKey, baseUrl } : {}),
    ...(service.preset === 'custom' ? { can: fields.can } : {}),
  };
}

/** Change key (or address, for a service without one): the address when the preset has a part to fill in, a key
 * when it takes one, and for custom what it can do. */
function ChangeDialog({
  service,
  open,
  onOpenChange,
}: {
  service: ServiceSummary;
  open: boolean;
  onOpenChange(open: boolean): void;
}) {
  const id = useId();
  const { session } = useServices();
  const preset = servicePresetOf(service.preset);
  const editable = Boolean(preset && 'edit' in preset);
  const keyed = Boolean(service.last4) || serviceKind(service) === 'key';
  const [baseUrl, setBaseUrl] = useState(service.baseUrl);
  const [apiKey, setApiKey] = useState('');
  const [can, setCan] = useState<Capability[]>(service.can);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const moved = normalAddress(baseUrl) !== normalAddress(service.baseUrl);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const withKey = Boolean(apiKey.trim());
    if (!serviceAddressOk(baseUrl, withKey)) return setError(t('Enter the service address, starting with https://'));
    // A saved key stays with the address it was saved for.
    if (keyed && service.preset !== 'custom' && !withKey && (moved || !service.last4))
      return setError(t('Enter the API key for this service'));
    if (service.preset === 'custom' && !can.length) return setError(t('Tick at least one thing it can do'));
    setBusy(true);
    try {
      await session.domains.services.update(serviceUpdateOf(service, { baseUrl, apiKey, can }));
      onOpenChange(false);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t('Service not saved'));
    }
    setBusy(false);
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <form onSubmit={event => void submit(event)} noValidate className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle>{keyed ? t('Change key') : t('Change address')}</DialogTitle>
            <DialogDescription>{serviceLabel(service)}</DialogDescription>
          </DialogHeader>
          <FieldGroup className="gap-3">
            <Field>
              <FieldLabel htmlFor={`${id}-url`}>{t('Service address')}</FieldLabel>
              <Input
                id={`${id}-url`}
                spellCheck={false}
                readOnly={!editable}
                value={baseUrl}
                onChange={event => {
                  setBaseUrl(event.target.value);
                  setError('');
                }}
                className={`${field} font-mono ${editable ? '' : 'text-muted-foreground'}`}
              />
            </Field>
            {keyed && (
              <Field>
                <FieldLabel htmlFor={`${id}-key`}>{t('API key')}</FieldLabel>
                <Input
                  id={`${id}-key`}
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={
                    service.last4 && !moved ? t('Saved key (…{last4})', { last4: service.last4 }) : t('API key')
                  }
                  value={apiKey}
                  onChange={event => {
                    setApiKey(event.target.value);
                    setError('');
                  }}
                  className={`${field} font-mono`}
                />
              </Field>
            )}
            {service.preset === 'custom' && <CapabilityBoxes can={can} onChange={setCan} />}
            {error && <FieldError>{error}</FieldError>}
          </FieldGroup>
          <DialogFooter>
            <DialogClose render={<Button type="button" variant="outline" />}>{t('Cancel')}</DialogClose>
            <Button type="submit" disabled={busy}>
              {busy && <Spinner />}
              {t('Save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** What a custom service can do, as checkboxes. */
export function CapabilityBoxes({ can, onChange }: { can: readonly Capability[]; onChange(can: Capability[]): void }) {
  const id = useId();
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="mb-2 font-medium text-sm">{t('What it can do')}</legend>
      {CAPABILITIES.map(capability => (
        <div key={capability} className="flex items-center gap-3 px-1">
          <Checkbox
            id={`${id}-${capability}`}
            checked={can.includes(capability)}
            onCheckedChange={checked =>
              onChange(CAPABILITIES.filter(item => (item === capability ? checked : can.includes(item))))
            }
          />
          <Label htmlFor={`${id}-${capability}`} className="font-normal">
            {CAPABILITY_LABELS[capability]}
          </Label>
        </div>
      ))}
    </fieldset>
  );
}

/** The Connection card: how the service is reached, with Change and Remove; a signed-out ChatGPT signs in here. */
function Connection({ service, uses }: { service: ServiceSummary; uses: readonly Use[] }) {
  const { session } = useServices();
  const act = useSettingsAction();
  const offline = useSituation().blocked.actions;
  const chatgpt = useChatGpt();
  const [changing, setChanging] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const kind = serviceKind(service);
  const preset = servicePresetOf(service.preset);
  const signedIn = kind === 'account' && !service.problem && Boolean(chatgpt?.account);
  const label =
    kind === 'account'
      ? signedIn
        ? t('Signed in')
        : t('Signed out')
      : kind === 'key' && service.last4
        ? keyNote(service.last4)
        : service.baseUrl;
  const note =
    kind === 'account'
      ? signedIn && chatgpt?.account
        ? chatgptAccountLabel(chatgpt.account)
        : t('Not signed in: sign in again to use it.')
      : kind === 'key'
        ? service.baseUrl
        : t('No key needed');
  const changeable = kind !== 'account' && (kind === 'key' || Boolean(preset && 'edit' in preset));
  return (
    <>
      <SettingsHeading>{t('Connection')}</SettingsHeading>
      <SettingsCard className="py-1.5">
        <Row label={<span className="wrap-anywhere">{label}</span>} note={note}>
          <div className="flex shrink-0 items-center gap-2">
            {changeable && (
              <Button
                variant="outline"
                size="sm"
                className="rounded-full"
                disabled={offline}
                onClick={() => setChanging(true)}
              >
                {kind === 'key' ? t('Change key') : t('Change address')}
              </Button>
            )}
            <Button
              variant="outline"
              size="sm"
              className="rounded-full hover:text-destructive"
              disabled={offline}
              onClick={() => setConfirm(true)}
            >
              {t('Remove')}
            </Button>
          </div>
        </Row>
        {kind === 'account' && !signedIn && (
          <div className="border-foreground/8 border-t py-3">
            <ChatGptSignIn state={chatgpt} />
          </div>
        )}
      </SettingsCard>
      {changing && <ChangeDialog service={service} open={changing} onOpenChange={setChanging} />}
      <ConfirmRemove
        service={service}
        uses={uses}
        open={confirm}
        onOpenChange={setConfirm}
        onRemove={() => {
          setConfirm(false);
          act(session.domains.services.remove(service.id));
        }}
      />
    </>
  );
}

/** The ChatGPT plan's limits, asked for when the page opens; nothing until they come or when the plan has none. */
function PlanLimits() {
  const { session } = useServices();
  const open = useAppState(state => state.link === 'open');
  const [usage] = useRequest(open ? () => session.domains.settings.usage() : undefined, [session, open]);
  const limits = usage.data?.limits;
  if (!limits) return null;
  return (
    <>
      <SettingsHeading>{t('Plan limits')}</SettingsHeading>
      <PlanLimitsCard limits={limits} />
    </>
  );
}

/** A service's page. Once removed the service is gone, and AI services shows its list again. */
export function ServiceDetail({
  service,
  state,
  lists,
}: {
  service: ServiceSummary;
  state: ServicesState;
  lists: ModelLists;
}) {
  const uses = usesOn(state.uses, service.id);
  const account = serviceKind(service) === 'account';
  const models = lists[modelsKey(service)]?.models ?? [];
  return (
    <>
      <Connection service={service} uses={uses} />
      {account && !service.problem && <PlanLimits />}
      <SettingsHeading>{t('Used for')}</SettingsHeading>
      <SettingsCard className="py-1.5">
        {uses.length ? (
          uses.map(use => (
            <Row key={use} label={USE_LABELS[use]}>
              <span className="min-w-0 truncate text-muted-foreground text-subheadline">
                {modelLabel(state.uses[use]!.model, models)}
              </span>
            </Row>
          ))
        ) : (
          <Row
            label={<span className="text-muted-foreground">{t('Nothing uses it yet.')}</span>}
            note={t('Pick one of its models for a use on the AI services page.')}
          />
        )}
      </SettingsCard>
      {account && (
        <p className="mt-3 px-1 text-caption-1 text-muted-foreground">
          {t(
            "Speech input with ChatGPT uses ChatGPT's unofficial dictation endpoint, which may stop working. ChatGPT keeps the recording in your account for 30 days.",
          )}
        </p>
      )}
    </>
  );
}
