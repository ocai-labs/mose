import { type FormEvent, useId, useState } from 'react';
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
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { useSettings, useSettingsAction } from '@/hooks/use-settings.ts';
import {
  addressProblem,
  type BrowserSettingsPatch,
  type BrowserSettingsState,
  type SearchEngine,
  searchEngines,
} from '@/lib/browser-settings.ts';
import { useServices, useSituation } from '@/lib/connection/context.ts';
import { t } from '@/lib/i18n.ts';
import { Row, SettingsCard, SettingsHeading, SettingsPending } from './shared.tsx';

type Editing = 'search' | 'home' | null;

/** The custom search address or the home page, typed in a dialog; the host's refusal shows under the field. */
function AddressForm({
  kind,
  initial,
  save,
  onDone,
}: {
  kind: 'search' | 'home';
  initial: string;
  save(patch: BrowserSettingsPatch): Promise<void>;
  onDone(): void;
}) {
  const id = useId();
  const search = kind === 'search';
  const [value, setValue] = useState(initial);
  const [problem, setProblem] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const local = addressProblem(value, search);
    if (local) return setProblem(local);
    setBusy(true);
    try {
      await save(search ? { search: 'custom', searchUrl: value.trim() } : { homePage: value.trim() });
      onDone();
    } catch (error) {
      setProblem(error instanceof Error ? error.message : t('Settings not saved'));
    }
    setBusy(false);
  };
  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-4">
      <DialogHeader>
        <DialogTitle>{search ? t('Custom search engine') : t('Home page')}</DialogTitle>
        <DialogDescription>
          {search
            ? t('The browser searches here from its address bar. Put %s where the search words go.')
            : t('The browser opens this page in each new window and tab.')}
        </DialogDescription>
      </DialogHeader>
      <Field data-invalid={!!problem || undefined}>
        <FieldLabel htmlFor={`${id}-address`}>{search ? t('Search address') : t('Web address')}</FieldLabel>
        <Input
          id={`${id}-address`}
          type="url"
          inputMode="url"
          autoComplete="off"
          spellCheck={false}
          autoFocus
          placeholder={search ? 'https://kagi.com/search?q=%s' : 'https://example.com'}
          value={value}
          aria-invalid={!!problem || undefined}
          onChange={event => {
            setValue(event.target.value);
            setProblem(undefined);
          }}
          className="h-9 rounded-full bg-background px-4 font-mono"
        />
        {problem && <FieldError>{problem}</FieldError>}
      </Field>
      <DialogFooter>
        <DialogClose render={<Button type="button" variant="outline" />}>{t('Cancel')}</DialogClose>
        <Button type="submit" disabled={busy || !value.trim()}>
          {busy && <Spinner />}
          {t('Save')}
        </Button>
      </DialogFooter>
    </form>
  );
}

/** A picker row's control: Change for a typed address, and the picker itself. */
function Picker({
  id,
  items,
  value,
  offline,
  onChange,
  onPick,
}: {
  id: string;
  items: { value: string; label: string }[];
  value: string;
  offline: boolean;
  /** Shown when there is an address to change. */
  onChange: (() => void) | undefined;
  onPick(value: string): void;
}) {
  return (
    <div className="flex shrink-0 items-center gap-2">
      {onChange && (
        <Button variant="ghost" size="sm" disabled={offline} onClick={onChange}>
          {t('Change')}
        </Button>
      )}
      <Select
        items={items}
        value={value}
        disabled={offline}
        onValueChange={next => {
          if (next) onPick(next);
        }}
      >
        <SelectTrigger id={id} className="min-w-0 max-w-56">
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
    </div>
  );
}

interface BrowserCardProps {
  browser: BrowserSettingsState;
  offline: boolean;
  /** Google, Bing, DuckDuckGo or the new tab page: no address to type. */
  send(patch: BrowserSettingsPatch): void;
  /** A typed address: resolves once the host saved it, rejects with its reason. */
  save(patch: BrowserSettingsPatch): Promise<void>;
}

/**
 * The search engine and home page of the box's browser. Custom and a web page open a dialog for the address;
 * "Applies when the agent is idle" stays on the rows until the browser has restarted with them.
 */
export function BrowserCard({ browser, offline, send, save }: BrowserCardProps) {
  const [editing, setEditing] = useState<Editing>(null);
  const pending = browser.pending ? t('Applies when the agent is idle') : undefined;
  const homes = [
    { value: 'newtab', label: t('New tab page') },
    { value: 'url', label: t('Web page…') },
  ];
  const note = (address: string | undefined) =>
    address || pending ? [address, pending].filter(Boolean).join(' · ') : undefined;
  return (
    <>
      <SettingsHeading>{t('Browser')}</SettingsHeading>
      <SettingsCard className="py-1.5">
        <Row
          label={t('Search engine')}
          htmlFor="settings-search-engine"
          note={note(browser.search === 'custom' ? browser.searchUrl : undefined)}
        >
          <Picker
            id="settings-search-engine"
            items={searchEngines()}
            value={browser.search}
            offline={offline}
            onChange={browser.search === 'custom' ? () => setEditing('search') : undefined}
            onPick={value => (value === 'custom' ? setEditing('search') : send({ search: value as SearchEngine }))}
          />
        </Row>
        <Row label={t('Home page')} htmlFor="settings-home-page" note={note(browser.homePage)}>
          <Picker
            id="settings-home-page"
            items={homes}
            value={browser.homePage ? 'url' : 'newtab'}
            offline={offline}
            onChange={browser.homePage ? () => setEditing('home') : undefined}
            onPick={value => (value === 'url' ? setEditing('home') : send({ homePage: null }))}
          />
        </Row>
      </SettingsCard>
      <Dialog open={!!editing} onOpenChange={open => !open && setEditing(null)}>
        <DialogContent>
          {editing && (
            <AddressForm
              kind={editing}
              initial={(editing === 'search' ? browser.searchUrl : browser.homePage) ?? ''}
              save={save}
              onDone={() => setEditing(null)}
            />
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

/** Settings → Browser. */
export function BrowserSettings() {
  const { session } = useServices();
  const { state, unavailable, error, retry } = useSettings();
  const act = useSettingsAction();
  const offline = useSituation().blocked.actions;
  if (!state) return <SettingsPending unavailable={unavailable} error={error} onRetry={retry} />;
  if (!state.browser) return null;
  const settings = session.domains.settings;
  return (
    <BrowserCard
      browser={state.browser}
      offline={offline}
      send={browser => act(settings.set({ browser }))}
      save={browser => settings.set({ browser })}
    />
  );
}
