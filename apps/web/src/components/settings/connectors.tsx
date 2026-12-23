import { type Connector, type ConnectorsState, MAX_CONNECTORS } from '@mose/protocol';
import { ChevronLeft, Plus, Server } from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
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
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { useRequest } from '@/hooks/use-request.ts';
import { useAppState, useServices, useSituation } from '@/lib/connection/context.ts';
import { isUnavailable } from '@/lib/connection/domain.ts';
import {
  canAddConnector,
  connectorNote,
  connectorStatus,
  connectorsPending,
  connectorTrouble,
  serverAddressProblem,
} from '@/lib/connectors.ts';
import { t } from '@/lib/i18n.ts';
import { cn } from '@/lib/utils';
import { SettingsCard, SettingsPending } from './shared.tsx';

/** The logo on a light tile, like an app icon (dark logos stay visible in dark mode); else a server. */
function Logo({ icon, size = 'sm' }: { icon?: string | undefined; size?: 'sm' | 'lg' }) {
  const box = size === 'lg' ? 'size-14 rounded-2xl p-2 text-xl' : 'size-8 rounded-lg p-1 text-subheadline';
  if (icon) return <img src={icon} alt="" loading="lazy" className={cn('shrink-0 bg-white object-contain', box)} />;
  return (
    <span
      aria-hidden="true"
      className={cn(
        'flex shrink-0 items-center justify-center bg-foreground/8 font-medium text-muted-foreground [&_svg]:size-4',
        box,
      )}
    >
      <Server />
    </span>
  );
}

/** A list row: logo, name, an optional muted line, and its action on the right. */
function Row({
  logo,
  name,
  note,
  trouble,
  dim,
  action,
}: {
  logo: ReactNode;
  name: string;
  note?: string | undefined;
  trouble?: boolean;
  dim?: boolean;
  action: ReactNode;
}) {
  return (
    <div className="flex min-h-12 items-center gap-3 not-first:border-foreground/8 not-first:border-t py-2">
      {logo}
      <span className={cn('flex min-w-0 flex-1 flex-col', dim && 'opacity-60')}>
        <span className="truncate text-subheadline leading-5">{name}</span>
        {note && (
          <span
            className={cn('truncate text-caption-1 text-muted-foreground leading-4', trouble && 'text-destructive')}
          >
            {note}
          </span>
        )}
      </span>
      {action}
    </div>
  );
}

const linkClass = 'shrink-0 px-2 font-medium text-sky-600 text-subheadline hover:underline dark:text-sky-400';

/** The servers, each with View, then Add custom connector (until there are MAX_CONNECTORS). */
function ServerList({
  state,
  onView,
  onAdd,
}: {
  state: ConnectorsState;
  onView(connector: Connector): void;
  onAdd(): void;
}) {
  const offline = useSituation().blocked.actions;
  const room = canAddConnector(state);
  return (
    <>
      {state.servers.length ? (
        <SettingsCard className="py-1">
          {state.servers.map(connector => (
            <Row
              key={connector.id}
              logo={<Logo icon={connector.icon} />}
              name={connector.name}
              note={connectorNote(connector)}
              trouble={connectorTrouble(connector)}
              dim={connector.state === 'off'}
              action={
                <button type="button" className={linkClass} onClick={() => onView(connector)}>
                  {t('View')}
                </button>
              }
            />
          ))}
        </SettingsCard>
      ) : (
        <SettingsCard className="py-3 text-muted-foreground text-subheadline">
          {t('Nothing connected yet.')}
        </SettingsCard>
      )}
      <p className="px-1 pt-2 text-caption-1 text-muted-foreground">
        {room
          ? t('Connect the agent to your own MCP servers, by their https address.')
          : t('At most {count} connectors. Remove one to add another.', { count: MAX_CONNECTORS })}
      </p>
      <Button variant="outline" className="mt-4 rounded-full" disabled={offline || !room} onClick={onAdd}>
        <Plus />
        {t('Add custom connector')}
      </Button>
    </>
  );
}

/** Remove asks first. */
function ConfirmRemove({
  connector,
  open,
  busy,
  onOpenChange,
  onRemove,
}: {
  connector: Connector;
  open: boolean;
  busy: boolean;
  onOpenChange(open: boolean): void;
  onRemove(): void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{t('Remove {name}?', { name: connector.name })}</DialogTitle>
          <DialogDescription>{t('The agent stops using it, and it is deleted from this computer.')}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" />}>{t('Cancel')}</DialogClose>
          <Button
            variant="destructive"
            disabled={busy}
            onClick={() => {
              onOpenChange(false);
              onRemove();
            }}
          >
            {t('Remove')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** One server: logo, name, description, what it is doing, whether the agent may use it, and Remove. */
function Detail({
  connector,
  onBack,
  onChange,
}: {
  connector: Connector;
  onBack(): void;
  onChange(state: ConnectorsState): void;
}) {
  const { session } = useServices();
  const offline = useSituation().blocked.actions;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [confirmRemove, setConfirmRemove] = useState(false);
  const settings = session.domains.settings;
  const run = async (action: () => Promise<ConnectorsState>, back = false) => {
    setBusy(true);
    setError(undefined);
    try {
      onChange(await action());
      if (back) onBack();
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Button
        variant="ghost"
        size="icon"
        className="-ml-2 rounded-full"
        aria-label={t('Back')}
        title={t('Back')}
        onClick={onBack}
      >
        <ChevronLeft />
      </Button>
      <div className="flex flex-col items-center gap-2 pt-2 pb-5 text-center">
        <Logo icon={connector.icon} size="lg" />
        <h3 className="font-semibold text-title-3">{connector.name}</h3>
        {connector.description && (
          <p className="max-w-md text-muted-foreground text-subheadline">{connector.description}</p>
        )}
      </div>
      <SettingsCard
        className={cn('text-subheadline', connectorTrouble(connector) ? 'text-destructive' : 'text-muted-foreground')}
      >
        {connectorStatus(connector)}
      </SettingsCard>
      <SettingsCard className="mt-3 py-1.5">
        <div className="flex min-h-11 items-center gap-3">
          <Label htmlFor="connector-enabled" className="flex-1 font-normal">
            {t('Let the agent use it')}
          </Label>
          <Switch
            id="connector-enabled"
            checked={connector.state !== 'off'}
            disabled={busy || offline}
            onCheckedChange={enabled => void run(() => settings.setConnectorEnabled(connector.id, enabled))}
          />
        </div>
      </SettingsCard>
      <div className="mt-4 flex flex-wrap gap-2">
        <Button
          variant="outline"
          className="rounded-full text-destructive"
          disabled={busy || offline}
          onClick={() => setConfirmRemove(true)}
        >
          {t('Remove')}
        </Button>
      </div>
      {connector.state !== 'off' && (
        <p className="px-1 pt-2 text-caption-1 text-muted-foreground">
          {t('Turning it off takes effect from the agent’s next message.')}
        </p>
      )}
      {error && <p className="px-1 pt-2 text-caption-1 text-destructive">{error}</p>}
      <ConfirmRemove
        connector={connector}
        open={confirmRemove}
        busy={busy}
        onOpenChange={setConfirmRemove}
        onRemove={() => void run(() => settings.removeConnector(connector.id), true)}
      />
    </>
  );
}

/** The name and address fields of Add custom connector. */
function AddFields({
  name,
  url,
  error,
  setName,
  setUrl,
}: {
  name: string;
  url: string;
  error: string | undefined;
  setName(value: string): void;
  setUrl(value: string): void;
}) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="connector-name">{t('Name')}</Label>
        <Input
          id="connector-name"
          value={name}
          maxLength={60}
          autoComplete="off"
          onChange={event => setName(event.target.value)}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="connector-url">{t('Server address')}</Label>
        <Input
          id="connector-url"
          value={url}
          maxLength={512}
          inputMode="url"
          autoComplete="off"
          placeholder="https://"
          onChange={event => setUrl(event.target.value)}
        />
      </div>
      {error && <p className="text-caption-1 text-destructive">{error}</p>}
    </div>
  );
}

/** Add custom connector: a name and the server's https address. */
function AddCustom({
  open,
  onOpenChange,
  onAdded,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  onAdded(state: ConnectorsState): void;
}) {
  const { session } = useServices();
  const offline = useSituation().blocked.actions;
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (!open) {
      setName('');
      setUrl('');
      setError(undefined);
    }
  }, [open]);
  const submit = async () => {
    const problem = serverAddressProblem(url);
    if (problem) return setError(problem);
    setBusy(true);
    setError(undefined);
    try {
      onAdded(await session.domains.settings.addConnector(name.trim(), url.trim()));
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <form
          className="contents"
          onSubmit={event => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>{t('Add custom connector')}</DialogTitle>
            <DialogDescription>{t('Connect an MCP server by its https address.')}</DialogDescription>
          </DialogHeader>
          <AddFields name={name} url={url} error={error} setName={setName} setUrl={setUrl} />
          <DialogFooter>
            <DialogClose render={<Button type="button" variant="outline" />}>{t('Cancel')}</DialogClose>
            <Button type="submit" disabled={busy || offline || !name.trim() || !url.trim()}>
              {busy && <Spinner />}
              {t('Add')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** While a server connects the page asks again `every` ms after each answer, for at most `limit` ms. */
export const CONNECTORS_POLL = { every: 3000, limit: 120_000 };

/**
 * Asks for the list `every` ms after the last answer landed (a slow host is never asked twice at once), shows each
 * answer, and stops once nothing is connecting, the host has not built connectors, or `limit` ms passed. An answer
 * that lands after stop() is dropped: the page stops it when an action answers (its list is newer) or it closes.
 * Returns stop.
 */
export function pollConnectors(
  ask: () => Promise<ConnectorsState>,
  show: (state: ConnectorsState) => void,
  { every, limit } = CONNECTORS_POLL,
): () => void {
  const until = Date.now() + limit;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const next = () => {
    if (stopped || Date.now() + every > until) return;
    timer = setTimeout(() => {
      ask().then(
        state => {
          if (stopped) return;
          show(state);
          if (connectorsPending(state)) next();
        },
        (failure: unknown) => {
          if (!stopped && !isUnavailable(failure)) next();
        },
      );
    }, every);
  };
  next();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

/** Settings → Connectors: the user's own MCP servers. While one is still connecting the page polls (pollConnectors). */
export function Connectors() {
  const { session } = useServices();
  const open = useAppState(state => state.link === 'open');
  const [answer, setAnswer, retry] = useRequest(open ? () => session.domains.settings.connectors() : undefined, [
    session,
    open,
  ]);
  const [viewing, setViewing] = useState<string>();
  const [adding, setAdding] = useState(false);
  // Counts the actions answered: each restarts polling, so a poll sent before it cannot overwrite its list.
  const [actions, setActions] = useState(0);
  const state = answer.data;
  const pending = connectorsPending(state);
  // biome-ignore lint/correctness/useExhaustiveDependencies: actions restarts the poll on purpose; setAnswer is a state setter
  useEffect(() => {
    if (!pending || !open) return;
    return pollConnectors(
      () => session.domains.settings.connectors(),
      next => setAnswer({ data: next }),
    );
  }, [pending, open, session, actions]);
  if (!state) return <SettingsPending unavailable={answer.unavailable} error={answer.error} onRetry={retry} />;
  const set = (next: ConnectorsState) => {
    setAnswer({ data: next });
    setActions(count => count + 1);
  };
  const detail = viewing ? state.servers.find(connector => connector.id === viewing) : undefined;
  if (detail) return <Detail connector={detail} onBack={() => setViewing(undefined)} onChange={set} />;
  return (
    <>
      {answer.error && <p className="px-1 pb-2 text-caption-1 text-destructive">{answer.error}</p>}
      <ServerList state={state} onView={connector => setViewing(connector.id)} onAdd={() => setAdding(true)} />
      <AddCustom
        open={adding}
        onOpenChange={setAdding}
        onAdded={next => {
          set(next);
          setAdding(false);
        }}
      />
    </>
  );
}
