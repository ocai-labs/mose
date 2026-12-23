// Settings → AI services: the services this host is connected to (a ChatGPT sign-in, an
// API key, a service on this computer), each configured once, and the uses (chat, browser, background, speech input)
// that each pick one service's model. A service and Add service open in place as sub-pages with a back button, like
// Passwords'; the page renders its own title for that.
import {
  CAPABILITY_OF_USE,
  type Capability,
  type ModelOption,
  type ReasoningEffort,
  type ServicePresetId,
  type ServiceSummary,
  servicePresetOf,
  type Use,
  type UseChoice,
} from '@mose/protocol';
import { ChevronRight, Plus } from 'lucide-react';
import { type FormEvent, type ReactNode, useEffect, useId, useState } from 'react';
import { chatgptAccountLabel, useChatGpt } from '@/components/chatgpt-sign-in.tsx';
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
import { Field, FieldError, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useRequest } from '@/hooks/use-request.ts';
import { useSettingsAction } from '@/hooks/use-settings.ts';
import { useAppState, useServices, useSituation } from '@/lib/connection/context.ts';
import { type ModelList, modelsKey, type ServicesState } from '@/lib/connection/services.ts';
import { t } from '@/lib/i18n.ts';
import {
  choiceOf,
  choiceValue,
  connectedPreset,
  keyNote,
  kindLabel,
  modelLabel,
  modelsFor,
  presetLabel,
  serviceKind,
  serviceLabel,
  servicesFor,
  USE_LABELS,
} from '@/lib/services.ts';
import { cn } from '@/lib/utils';
import { AddService, NewService } from './add-service.tsx';
import { ServiceDetail } from './service-detail.tsx';
import { CapabilityChips, listRow, ServiceIcon, ServiceName } from './service-parts.tsx';
import {
  Row,
  SettingsCard,
  SettingsHeading,
  SettingsPageBody,
  SettingsPageHeader,
  SettingsPending,
} from './shared.tsx';
import { TryItButton, TryItResult, useTryIt } from './try-it.tsx';

/** The models each saved service lists, by modelsKey. */
export type ModelLists = Readonly<Record<string, ModelList>>;

/** The note under a service's name: the ChatGPT account (or that it signed out), the key's last 4, or its address. */
export function serviceNote(service: ServiceSummary, account: string | undefined): string {
  if (service.problem === 'signed-out') return t('Not signed in: sign in again to use it.');
  const kind = serviceKind(service);
  if (kind === 'account') return account || t('Signed in');
  if (kind === 'key' && service.last4) return keyNote(service.last4);
  return service.baseUrl;
}

/** The Connected services card: a row per service that opens it, then Add service. */
export function ConnectedServices({
  services,
  onOpen,
  onAdd,
}: {
  services: readonly ServiceSummary[];
  onOpen(id: string): void;
  onAdd(): void;
}) {
  const chatgpt = useChatGpt();
  const account = chatgpt?.account && chatgptAccountLabel(chatgpt.account);
  return (
    <>
      <SettingsHeading>{t('Connected services')}</SettingsHeading>
      <SettingsCard className="overflow-hidden px-0 py-1">
        {services.map(service => {
          const kind = serviceKind(service);
          return (
            <button type="button" key={service.id} className={listRow} onClick={() => onOpen(service.id)}>
              <ServiceIcon kind={kind} />
              <span className="min-w-0 flex-1 leading-5">
                <ServiceName label={serviceLabel(service)} kind={kindLabel(kind)} />
                <span
                  className={cn(
                    'block truncate text-caption-1 text-muted-foreground',
                    service.problem && 'text-destructive',
                  )}
                >
                  {serviceNote(service, account)}
                </span>
              </span>
              <CapabilityChips can={service.can} />
              <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
            </button>
          );
        })}
        <button type="button" className={cn(listRow, 'min-h-11 text-primary')} onClick={() => onAdd()}>
          <span className="flex w-8 shrink-0 justify-center">
            <Plus className="size-4.5" />
          </span>
          {t('Add service')}
        </button>
      </SettingsCard>
      <p className="mt-2 px-1 text-caption-1 text-muted-foreground">
        {t(
          "Each service is set up once. Keys and sign-ins stay on the computer running Mose; the agent can't read them.",
        )}
      </p>
    </>
  );
}

const effortLabels: Record<string, string> = {
  none: t('None'),
  minimal: t('Minimal'),
  low: t('Low'),
  medium: t('Medium'),
  high: t('High'),
  xhigh: t('Extra high'),
  max: t('Max'),
};

/** "Default" in the effort picker (a value no effort has). */
const DEFAULT_EFFORT = 'default';

interface PickItem {
  value: string;
  label: string;
}

/** The effort picker's items for a model: Default (the model's own, when the list names it), then its efforts. */
export function effortItems(option: ModelOption): PickItem[] {
  const fallback = option.defaultEffort;
  return [
    {
      value: DEFAULT_EFFORT,
      label: t('Default ({effort})', { effort: fallback ? (effortLabels[fallback] ?? fallback) : '—' }),
    },
    ...(option.efforts ?? []).map(effort => ({ value: effort, label: effortLabels[effort] ?? effort })),
  ];
}

/** The picker's values that are no service's model (those hold a newline). */
const SAME_AS_CHAT = 'same-as-chat';
const OFF = 'off';
const ADD = 'add-service';
const TYPE_PREFIX = 'type-model ';

/** One service's group in a use's picker. */
export interface PickGroup {
  service: ServiceSummary;
  label: string;
  items: PickItem[];
  /** It lists no model for this use (or could not be read): its model name can be typed instead. */
  typed: boolean;
}

/**
 * A use's picker: one group per service that can do what the use needs, each with its models that do it (the saved
 * one first when the list lacks it, so it stays a choice). A service that is signed out is listed without models.
 */
export function pickGroups(use: Use, state: ServicesState, lists: ModelLists): PickGroup[] {
  const saved = state.uses[use];
  return servicesFor(state.services, use).map(service => {
    const list = service.problem ? undefined : lists[modelsKey(service)];
    const models = modelsFor(list?.models ?? [], use);
    const label = serviceLabel(service);
    const items = models.map(model => ({
      value: choiceValue({ service: service.id, model: model.model }),
      label: model.displayName,
    }));
    if (saved?.service === service.id && !models.some(model => model.model === saved.model))
      items.unshift({ value: choiceValue(saved), label: modelLabel(saved.model) });
    return { service, label, items, typed: Boolean(list && !models.length) };
  });
}

/** What the picker's trigger shows: "model · service", muted after the dot. */
function ChoiceText({ choice, state, lists }: { choice: UseChoice; state: ServicesState; lists: ModelLists }) {
  const service = state.services.find(item => item.id === choice.service);
  const models = service ? (lists[modelsKey(service)]?.models ?? []) : [];
  return (
    <span className="truncate">
      {modelLabel(choice.model, models)}
      <span className="text-muted-foreground"> · {service ? serviceLabel(service) : choice.service}</span>
    </span>
  );
}

/** A model name for a service that lists none, typed in a small dialog. */
function TypeModelDialog({
  service,
  onOpenChange,
  onPick,
}: {
  service: ServiceSummary | undefined;
  onOpenChange(open: boolean): void;
  onPick(model: string): void;
}) {
  const id = useId();
  const [model, setModel] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    if (service) {
      setModel('');
      setError('');
    }
  }, [service]);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const name = model.trim();
    if (!/^[\w.:/@+-]{1,128}$/.test(name)) return setError(t('Enter the model name the service uses'));
    onPick(name);
    onOpenChange(false);
  };
  return (
    <Dialog open={service !== undefined} onOpenChange={onOpenChange}>
      <DialogContent>
        <form onSubmit={submit} noValidate className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle>{t('Enter a model name')}</DialogTitle>
            <DialogDescription>
              {t('{service} lists no models for this. Enter the name of the model it runs.', {
                service: service ? serviceLabel(service) : '',
              })}
            </DialogDescription>
          </DialogHeader>
          <Field>
            <FieldLabel htmlFor={`${id}-model`}>{t('Model name')}</FieldLabel>
            <Input
              id={`${id}-model`}
              spellCheck={false}
              value={model}
              onChange={event => {
                setModel(event.target.value);
                setError('');
              }}
              className="h-9 rounded-full bg-background px-4 font-mono"
            />
            {error && <FieldError>{error}</FieldError>}
          </Field>
          <DialogFooter>
            <DialogClose render={<Button type="button" variant="outline" />}>{t('Cancel')}</DialogClose>
            <Button type="submit">{t('Use model')}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * The picker of one use: the models grouped by service, "Same as chat" first for the browser and background (no
 * model of their own), Off for speech input once it has one, and last "Add a service that can do this".
 */
export function UsePicker({
  id,
  use,
  state,
  lists,
  onPick,
  onAdd,
}: {
  id: string;
  use: Use;
  state: ServicesState;
  lists: ModelLists;
  onPick(choice: UseChoice | null): void;
  onAdd(capability: Capability): void;
}) {
  const offline = useSituation().blocked.actions;
  const [typing, setTyping] = useState<ServiceSummary>();
  const saved = state.uses[use];
  const groups = pickGroups(use, state, lists);
  const followsChat = use === 'browser' || use === 'background';
  const first: PickItem[] = followsChat
    ? [{ value: SAME_AS_CHAT, label: t('Same as chat') }]
    : use === 'stt' && saved
      ? [{ value: OFF, label: t('Off') }]
      : [];
  const items = [
    ...first,
    ...groups.flatMap(group => group.items.map(item => ({ ...item, label: `${item.label} · ${group.label}` }))),
  ];
  const value = saved ? choiceValue(saved) : followsChat ? SAME_AS_CHAT : null;
  const pick = (next: string | null) => {
    if (!next || next === value) return;
    if (next === ADD) return onAdd(CAPABILITY_OF_USE[use]);
    if (next === SAME_AS_CHAT || next === OFF) return onPick(null);
    if (next.startsWith(TYPE_PREFIX))
      return setTyping(state.services.find(s => s.id === next.slice(TYPE_PREFIX.length)));
    const choice = choiceOf(next);
    if (choice) onPick(choice);
  };
  return (
    <>
      <Select items={items} value={value} disabled={offline} onValueChange={pick}>
        <SelectTrigger id={id} className="min-w-0 max-w-64 rounded-full bg-background">
          <SelectValue placeholder={t('Choose a model')}>
            {(current: string | null) =>
              !current ? (
                <span className="text-muted-foreground">{t('Choose a model')}</span>
              ) : current === SAME_AS_CHAT ? (
                t('Same as chat')
              ) : saved ? (
                <ChoiceText choice={saved} state={state} lists={lists} />
              ) : null
            }
          </SelectValue>
        </SelectTrigger>
        <SelectContent className="w-auto min-w-(--anchor-width)" alignItemWithTrigger={false}>
          {first.map(item => (
            <SelectItem key={item.value} value={item.value}>
              {item.label}
            </SelectItem>
          ))}
          {groups.map(group => (
            <SelectGroup key={group.service.id}>
              <SelectLabel>
                {group.label}
                {group.service.problem && ` · ${t('signed out')}`}
              </SelectLabel>
              {group.items.map(item => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
              {group.typed && (
                <SelectItem value={`${TYPE_PREFIX}${group.service.id}`}>{t('Enter a model name…')}</SelectItem>
              )}
            </SelectGroup>
          ))}
          <SelectSeparator />
          <SelectItem value={ADD} className="text-primary">
            {t('Add a service that can do this')}
          </SelectItem>
        </SelectContent>
      </Select>
      <TypeModelDialog
        service={typing}
        onOpenChange={open => !open && setTyping(undefined)}
        onPick={model => typing && onPick({ service: typing.id, model })}
      />
    </>
  );
}

/** Each use's note: what it is for, or what happens without a model of its own. */
function noteOfUse(use: Use, state: ServicesState): string {
  const set = Boolean(state.uses[use]);
  switch (use) {
    case 'chat':
      return t('The model you talk to Mose with in chat.');
    case 'browser':
      return set
        ? t('A browser agent on this model does the browsing the chat hands it.')
        : t('The chat model drives the browser itself.');
    case 'background':
      return set
        ? t('Work you did not start in chat runs on this model: scheduled tasks, reviews, nightly notes.')
        : t('Scheduled tasks, reviews and nightly notes run on the chat model.');
    case 'stt':
      return t('The microphone in the message field.');
  }
}

/** The chat model's reasoning effort, indented under Chat, when the chosen model offers efforts. */
function EffortRow({
  choice,
  option,
  onPick,
}: {
  choice: UseChoice;
  option: ModelOption;
  onPick(effort: ReasoningEffort | undefined): void;
}) {
  const offline = useSituation().blocked.actions;
  const items = effortItems(option);
  // A saved effort the model does not offer shows as Default.
  const value = choice.effort && option.efforts?.includes(choice.effort) ? choice.effort : DEFAULT_EFFORT;
  return (
    <div className="pl-4">
      <Row
        label={t('Reasoning effort')}
        htmlFor="settings-effort"
        note={t('Higher thinks longer and uses more quota.')}
      >
        <Select
          items={items}
          value={value}
          disabled={offline}
          onValueChange={next => {
            if (next && next !== value) onPick(next === DEFAULT_EFFORT ? undefined : (next as ReasoningEffort));
          }}
        >
          <SelectTrigger id="settings-effort" className="min-w-0 rounded-full bg-background">
            <SelectValue />
          </SelectTrigger>
          <SelectContent className="w-auto min-w-(--anchor-width)">
            {items.map(item => (
              <SelectItem key={item.value} value={item.value}>
                {item.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Row>
    </div>
  );
}

/** Speech input's row: Try it beside the picker once it has a working model, and what Try it heard under it. */
function SpeechRow({ state, picker }: { state: ServicesState; picker: ReactNode }) {
  const tryIt = useTryIt();
  const choice = state.uses.stt;
  const service = choice && state.services.find(item => item.id === choice.service);
  const ready = Boolean(service && !service.problem);
  return (
    <>
      <Row label={USE_LABELS.stt} htmlFor="settings-use-stt" note={tryIt.status ?? noteOfUse('stt', state)}>
        <div className="flex min-w-0 shrink-0 items-center gap-1">
          {ready && <TryItButton state={tryIt} />}
          {picker}
        </div>
      </Row>
      <TryItResult state={tryIt} />
    </>
  );
}

/** The Uses card: Chat (with its effort), Browser, Background, Speech input, and Read aloud to come. */
export function UsesCard({
  state,
  lists,
  onPick,
  onAdd,
}: {
  state: ServicesState;
  lists: ModelLists;
  onPick(use: Use, choice: UseChoice | null): void;
  onAdd(capability: Capability): void;
}) {
  const picker = (use: Use) => (
    <UsePicker
      id={`settings-use-${use}`}
      use={use}
      state={state}
      lists={lists}
      onPick={choice => onPick(use, choice)}
      onAdd={onAdd}
    />
  );
  const chat = state.uses.chat;
  const chatService = chat && state.services.find(item => item.id === chat.service);
  const chatModel = chatService && lists[modelsKey(chatService)]?.models.find(item => item.model === chat.model);
  const chatNote =
    chatService?.problem === 'signed-out'
      ? t('{service} is signed out: sign in again to chat.', { service: serviceLabel(chatService) })
      : noteOfUse('chat', state);
  return (
    <>
      <SettingsHeading>{t('Uses')}</SettingsHeading>
      <SettingsCard className="py-1.5">
        <Row label={USE_LABELS.chat} htmlFor="settings-use-chat" note={chatNote}>
          {picker('chat')}
        </Row>
        {chat && chatModel?.efforts?.length ? (
          <EffortRow
            choice={chat}
            option={chatModel}
            onPick={effort =>
              onPick('chat', { service: chat.service, model: chat.model, ...(effort ? { effort } : {}) })
            }
          />
        ) : null}
        {(['browser', 'background'] as const).map(use => (
          <Row key={use} label={USE_LABELS[use]} htmlFor={`settings-use-${use}`} note={noteOfUse(use, state)}>
            {picker(use)}
          </Row>
        ))}
        <SpeechRow state={state} picker={picker('stt')} />
        <Row
          label={<span className="text-muted-foreground">{t('Read aloud')}</span>}
          note={t('Reads replies out loud; calls will use it too.')}
        >
          <span className="shrink-0 rounded-full bg-foreground/6 px-2.5 py-1 text-caption-1 text-muted-foreground">
            {t('Coming soon')}
          </span>
        </Row>
      </SettingsCard>
      <p className="mt-2 px-1 text-caption-1 text-muted-foreground">
        {t('Each list only shows the services and models that can do it.')}
      </p>
    </>
  );
}

/**
 * The models of every saved service that works, asked for each time the page opens (and when a service's address or
 * key changes); the ones read last time show at once meanwhile.
 */
function useModelLists(services: readonly ServiceSummary[] | undefined): ModelLists {
  const { session } = useServices();
  const open = useAppState(state => state.link === 'open');
  const keys = (services ?? []).map(modelsKey).join('\n');
  // biome-ignore lint/correctness/useExhaustiveDependencies: keys stands for the services (their ids, addresses and keys)
  useEffect(() => {
    if (!open || !services) return;
    for (const service of services)
      if (!service.problem)
        session.domains.services.listModels({ id: service.id }, service).catch(() => {
          // Shown as no models: the picker then offers to type the model's name.
        });
  }, [session, open, keys]);
  return useAppState(state => state.services.models) ?? {};
}

type View =
  | { at: 'list' }
  | { at: 'service'; id: string }
  | { at: 'add'; capability?: Capability | undefined }
  | { at: 'new'; preset: ServicePresetId; capability?: Capability | undefined };

/** Settings → AI services: the connected services, then the uses; a service, Add service and a new one as sub-pages. */
export function AiServices() {
  const { session } = useServices();
  const act = useSettingsAction();
  const open = useAppState(state => state.link === 'open');
  const services = session.domains.services;
  const [answer, , retry] = useRequest(open ? () => services.get() : undefined, [session, open]);
  const state = useAppState(app => app.services.state);
  const lists = useModelLists(state?.services);
  const [view, setView] = useState<View>({ at: 'list' });
  const list = () => setView({ at: 'list' });
  // A service that is gone (removed here or elsewhere) falls back to the list.
  const opened = view.at === 'service' ? state?.services.find(item => item.id === view.id) : undefined;
  // ChatGPT is added by signing in: once it is there, its new page is its own page.
  const added = view.at === 'new' && state ? connectedPreset(state.services, view.preset) : undefined;
  const shown = opened ?? added;
  const preset = view.at === 'new' ? servicePresetOf(view.preset) : undefined;
  const at = shown ? 'service' : view.at === 'service' ? 'list' : view.at;
  const title = shown
    ? serviceLabel(shown)
    : at === 'add'
      ? t('Add service')
      : at === 'new' && preset
        ? presetLabel(preset)
        : t('AI services');
  const capability = view.at === 'add' || view.at === 'new' ? view.capability : undefined;
  const back = at === 'list' ? undefined : at === 'new' ? () => setView({ at: 'add', capability }) : list;
  const add = (capability?: Capability) => setView({ at: 'add', capability });
  return (
    <>
      <SettingsPageHeader title={title} onBack={back} />
      <SettingsPageBody>
        {!state ? (
          <SettingsPending unavailable={answer.unavailable} error={answer.error} onRetry={retry} />
        ) : shown ? (
          <ServiceDetail service={shown} state={state} lists={lists} />
        ) : view.at === 'add' ? (
          <AddService
            services={state.services}
            capability={capability}
            onOpen={id => setView({ at: 'service', id })}
            onNew={next => setView({ at: 'new', preset: next, capability })}
          />
        ) : view.at === 'new' ? (
          <NewService
            preset={view.preset}
            onCancel={() => setView({ at: 'add', capability })}
            onAdded={id => setView({ at: 'service', id })}
          />
        ) : (
          <>
            <ConnectedServices services={state.services} onOpen={id => setView({ at: 'service', id })} onAdd={add} />
            <UsesCard
              state={state}
              lists={lists}
              onPick={(use, choice) => act(services.setUse(use, choice))}
              onAdd={add}
            />
          </>
        )}
      </SettingsPageBody>
    </>
  );
}
