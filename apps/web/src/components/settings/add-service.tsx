// Settings → AI services → Add service: the presets by how they connect (a sign-in, an API key, a service on this
// computer, anything else), each with what it can do. One already connected opens its own page instead of adding a
// second (the host would allow it; the page does not offer it). Picking one opens its form: ChatGPT's sign-in, or
// the address and key (and for Custom what it can do), checked by listing its models before it is saved.
import {
  type Capability,
  SERVICE_PRESETS,
  type ServicePreset,
  type ServicePresetId,
  type ServiceSummary,
  servicePresetOf,
} from '@mose/protocol';
import { ChevronRight } from 'lucide-react';
import { type FormEvent, Fragment, useEffect, useId, useState } from 'react';
import { ChatGptSignIn, useChatGpt } from '@/components/chatgpt-sign-in.tsx';
import { Button } from '@/components/ui/button';
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { useServices, useSituation } from '@/lib/connection/context.ts';
import { t } from '@/lib/i18n.ts';
import {
  connectedPreset,
  keyField,
  presetLabel,
  presetsFor,
  type ServiceFields,
  serviceAddOf,
  serviceFields,
  serviceProblem,
} from '@/lib/services.ts';
import { cn } from '@/lib/utils';
import { CapabilityBoxes } from './service-detail.tsx';
import { CapabilityChips, listRow, presetKind, ServiceIcon, ServiceName } from './service-parts.tsx';
import { SettingsCard, SettingsHeading } from './shared.tsx';

const GROUPS: { group: ServicePreset['group']; label: string }[] = [
  { group: 'account', label: t('Sign-in') },
  { group: 'key', label: t('API key') },
  { group: 'local', label: t('This computer · no key') },
  { group: 'other', label: t('Other') },
];

/** A line about a preset, where its name does not say enough. */
function presetNote(id: ServicePresetId): string | undefined {
  switch (id) {
    case 'chatgpt':
      return t('Uses your ChatGPT plan instead of paying per use');
    case 'gateway':
      return t("One key for many providers' models");
    case 'local-stt':
      return t('Whisper or the like that you run yourself, speaking the OpenAI API');
    case 'custom':
      return t('Any service that speaks the OpenAI API; you tick what it can do');
    default:
      return undefined;
  }
}

/** One preset in the list each group; a connected one says so and opens its page. */
export interface PresetRow {
  preset: ServicePreset;
  connected: ServiceSummary | undefined;
}

/** The groups Add service lists, each with its presets (only those that can do `capability`, when one is given). */
export function addServiceGroups(services: readonly ServiceSummary[], capability?: Capability) {
  const presets = presetsFor(capability);
  return GROUPS.map(({ group, label }) => ({
    label,
    rows: presets
      .filter(preset => preset.group === group)
      .map(preset => ({ preset, connected: connectedPreset(services, preset.id) })),
  })).filter(group => group.rows.length);
}

/** Add service: the presets by group, what each can do, and which are connected already. */
export function AddService({
  services,
  capability,
  onOpen,
  onNew,
}: {
  services: readonly ServiceSummary[];
  capability?: Capability | undefined;
  onOpen(id: string): void;
  onNew(preset: ServicePresetId): void;
}) {
  const offline = useSituation().blocked.actions;
  return (
    <>
      <p className="px-1 text-subheadline">
        {capability
          ? t('Only the services that can do this are listed.')
          : t('The labels show what each service can do. Once added, its models show in the lists of those uses.')}
      </p>
      {addServiceGroups(services, capability).map(group => (
        <Fragment key={group.label}>
          <SettingsHeading>{group.label}</SettingsHeading>
          <SettingsCard className="overflow-hidden px-0 py-1">
            {group.rows.map(({ preset, connected }) => {
              const note = connected ? t('Connected') : presetNote(preset.id);
              return (
                <button
                  type="button"
                  key={preset.id}
                  className={listRow}
                  disabled={!connected && offline}
                  onClick={() => (connected ? onOpen(connected.id) : onNew(preset.id))}
                >
                  <ServiceIcon kind={presetKind(preset)} />
                  <span className="min-w-0 flex-1 leading-5">
                    <ServiceName label={presetLabel(preset)} kind={undefined} />
                    {note && (
                      <span
                        className={cn(
                          'block truncate text-caption-1 text-muted-foreground',
                          connected && 'text-primary',
                        )}
                      >
                        {note}
                      </span>
                    )}
                  </span>
                  <CapabilityChips can={preset.can} />
                  <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
                </button>
              );
            })}
          </SettingsCard>
        </Fragment>
      ))}
    </>
  );
}

/** The models a service being added lists, read by the host after a short pause in typing: a check before saving. */
function useListedModels(fields: ServiceFields, wanted: boolean) {
  const { session } = useServices();
  const [listed, setListed] = useState<{ count: number; error?: string | undefined }>();
  const { preset, baseUrl, apiKey } = fields;
  useEffect(() => {
    setListed(undefined);
    if (!wanted) return;
    let live = true;
    const timer = setTimeout(() => {
      const add = serviceAddOf({ preset, baseUrl, apiKey, can: [] });
      session.domains.services
        .listModels({ preset, baseUrl: add.baseUrl, apiKey: add.apiKey })
        .then(result => live && setListed({ count: result.models.length, error: result.error }))
        .catch(
          (reason: unknown) => live && setListed({ count: 0, error: reason instanceof Error ? reason.message : '' }),
        );
    }, 600);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [session, preset, baseUrl, apiKey, wanted]);
  if (!listed) return '';
  if (listed.count) return t('{count} models found.', { count: listed.count });
  return listed.error
    ? t('Could not list models ({reason}).', { reason: listed.error })
    : t('The service listed no models; you can type a model name when you pick one.');
}

/** A new service's form: the address (fixed unless the preset has a part to fill in), the key, and for Custom what
 * it can do. Add sends services.add; the new service's page follows. */
function ServiceForm({
  preset,
  onCancel,
  onAdded,
}: {
  preset: ServicePresetId;
  onCancel(): void;
  onAdded(id: string): void;
}) {
  const id = useId();
  const { session } = useServices();
  const offline = useSituation().blocked.actions;
  const [fields, setFields] = useState(() => serviceFields(preset));
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const item = servicePresetOf(preset) ?? SERVICE_PRESETS[0];
  const editable = 'edit' in item;
  const key = keyField(preset);
  const ready = serviceProblem({ ...fields, can: fields.can.length ? fields.can : ['chat'] }) === undefined;
  const hint = useListedModels(fields, ready);
  const edit = (change: Partial<ServiceFields>) => {
    setFields(previous => ({ ...previous, ...change }));
    setError('');
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const problem = serviceProblem(fields);
    if (problem) return setError(problem);
    setBusy(true);
    try {
      const { added } = await session.domains.services.add(serviceAddOf(fields));
      if (added) onAdded(added);
      else onCancel();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t('Service not saved'));
    }
    setBusy(false);
  };
  const input = 'h-9 rounded-full bg-background px-4 font-mono';
  return (
    <form onSubmit={event => void submit(event)} noValidate>
      <p className="px-1 text-subheadline">{t('The service must speak the OpenAI API.')}</p>
      <SettingsCard className="mt-3 py-3.5">
        <FieldGroup className="gap-3">
          <Field>
            <FieldLabel htmlFor={`${id}-url`}>{t('Service address')}</FieldLabel>
            <Input
              id={`${id}-url`}
              spellCheck={false}
              placeholder="https://…/v1"
              readOnly={!editable}
              value={fields.baseUrl}
              onChange={event => edit({ baseUrl: event.target.value })}
              className={cn(input, !editable && 'text-muted-foreground')}
            />
          </Field>
          {key !== 'none' && (
            <Field>
              <FieldLabel htmlFor={`${id}-key`}>
                {key === 'optional' ? t('API key (optional)') : t('API key')}
              </FieldLabel>
              <Input
                id={`${id}-key`}
                type="password"
                autoComplete="off"
                spellCheck={false}
                placeholder={t('API key')}
                value={fields.apiKey}
                onChange={event => edit({ apiKey: event.target.value })}
                className={input}
              />
            </Field>
          )}
          {preset === 'custom' && <CapabilityBoxes can={fields.can} onChange={can => edit({ can })} />}
          {hint && !error && <FieldDescription className="text-caption-1">{hint}</FieldDescription>}
          {error && <FieldError>{error}</FieldError>}
        </FieldGroup>
      </SettingsCard>
      <p className="mt-2 px-1 text-caption-1 text-muted-foreground">
        {key === 'none'
          ? t('It runs on this computer, so it needs no key.')
          : t("The key stays on the computer running Mose; the agent can't read it.")}
      </p>
      <div className="mt-4 flex justify-end gap-2">
        <Button type="button" variant="outline" className="rounded-full" onClick={onCancel}>
          {t('Cancel')}
        </Button>
        <Button type="submit" className="rounded-full" disabled={busy || offline}>
          {busy && <Spinner />}
          {t('Add')}
        </Button>
      </div>
    </form>
  );
}

/** A preset being added: ChatGPT signs in (the host adds it then, and its page follows), the rest fill in a form. */
export function NewService({
  preset,
  onCancel,
  onAdded,
}: {
  preset: ServicePresetId;
  onCancel(): void;
  onAdded(id: string): void;
}) {
  const chatgpt = useChatGpt();
  if (preset !== 'chatgpt') return <ServiceForm preset={preset} onCancel={onCancel} onAdded={onAdded} />;
  return (
    <>
      <p className="px-1 text-subheadline">
        {t('Mose signs in the way Codex does and uses the models your ChatGPT plan includes.')}
      </p>
      <SettingsCard className="mt-3 py-3.5">
        <ChatGptSignIn state={chatgpt} />
      </SettingsCard>
      <p className="mt-2 px-1 text-caption-1 text-muted-foreground">
        {t("The sign-in stays on the computer running Mose; the agent can't read it.")}
      </p>
    </>
  );
}
