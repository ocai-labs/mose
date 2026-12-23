import type { SettingsState } from '@mose/protocol';
import { type LucideIcon, Monitor, Moon, Sun } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { useSettings, useSettingsAction } from '@/hooks/use-settings.ts';
import { useServices, useSituation } from '@/lib/connection/context.ts';
import { formatAt } from '@/lib/format.ts';
import { t } from '@/lib/i18n.ts';
import { setThemeMode, type ThemeMode, useThemeMode } from '@/lib/theme.ts';
import { Row, SettingsCard, SettingsHeading, SettingsPending } from './shared.tsx';

const modes: { mode: ThemeMode; label: string; icon: LucideIcon }[] = [
  { mode: 'light', label: t('Light'), icon: Sun },
  { mode: 'dark', label: t('Dark'), icon: Moon },
  { mode: 'system', label: t('System'), icon: Monitor },
];

function ModeSwitch() {
  const current = useThemeMode();
  return (
    <ToggleGroup
      aria-label={t('Appearance')}
      value={[current]}
      onValueChange={next => {
        if (next[0]) setThemeMode(next[0] as ThemeMode);
      }}
      className="gap-0 rounded-full bg-foreground/8 p-0.5"
    >
      {modes.map(({ mode, label, icon: Icon }) => (
        <ToggleGroupItem
          key={mode}
          value={mode}
          title={label}
          aria-label={label}
          className="size-8 min-w-0 rounded-full p-0 text-muted-foreground transition-colors hover:bg-transparent hover:text-foreground aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-sm"
        >
          <Icon />
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}

/** The list comes from the browser; the host checks the zone again before saving it. */
function TimeZoneRow({ settings }: { settings: SettingsState }) {
  const { session } = useServices();
  const act = useSettingsAction();
  const offline = useSituation().blocked.actions;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  const zones = Intl.supportedValuesOf?.('timeZone') ?? [];
  const clock = formatAt(now, settings.timeZone, {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'short',
  });
  const zoneItems = [
    { value: '', label: t('Follow computer ({zone})', { zone: settings.defaultTimeZone }) },
    ...(zones.includes(settings.timeZone) ? zones : [settings.timeZone, ...zones]).map(zone => ({
      value: zone,
      label: zone,
    })),
  ];
  return (
    <Row label={t('Time zone')} htmlFor="settings-time-zone" note={t('Current time: {time}', { time: clock })}>
      <Select
        items={zoneItems}
        value={settings.custom ? settings.timeZone : ''}
        disabled={offline}
        onValueChange={zone => act(session.domains.settings.set({ timeZone: zone || null }))}
      >
        <SelectTrigger id="settings-time-zone" className="min-w-0 max-w-56">
          <SelectValue />
        </SelectTrigger>
        <SelectContent className="w-auto min-w-(--anchor-width)">
          {zoneItems.map(item => (
            <SelectItem key={item.value} value={item.value}>
              {item.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Row>
  );
}

function TimeZoneSettings() {
  const { state, unavailable, error, retry } = useSettings();
  return (
    <>
      <SettingsHeading>{t('Time')}</SettingsHeading>
      {state ? (
        <SettingsCard className="py-1.5">
          <TimeZoneRow settings={state} />
        </SettingsCard>
      ) : (
        <SettingsCard>
          <SettingsPending unavailable={unavailable} error={error} onRetry={retry} />
        </SettingsCard>
      )}
    </>
  );
}

/** Appearance (this browser's own) and the time zone (the host's, which dates memory and tells the agent the time). */
export function General() {
  return (
    <>
      <SettingsCard className="py-1.5">
        <Row label={t('Appearance')}>
          <ModeSwitch />
        </Row>
      </SettingsCard>
      <TimeZoneSettings />
    </>
  );
}
