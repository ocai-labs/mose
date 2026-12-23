// The Ideas settings: ideas on or off, a batch after each nightly reflection, and how
// many ideas a batch keeps.
import type { IdeaSettings, IdeasState } from '@mose/protocol';
import { SectionHeading } from '@/components/section-heading.tsx';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { t } from '@/lib/i18n.ts';

const COUNTS = [2, 3, 4, 6, 8];

export function IdeaSettingsSection({
  state,
  disabled,
  onChange,
}: {
  state: IdeasState;
  disabled: boolean;
  onChange(settings: Partial<IdeaSettings>): void;
}) {
  return (
    <section aria-label={t('Idea settings')}>
      <SectionHeading>{t('Settings')}</SectionHeading>
      <div className="flex flex-col gap-1 rounded-2xl border px-4 py-1.5">
        <div className="flex min-h-11 items-center gap-3">
          <Label htmlFor="ideas-enabled" className="flex-1 font-normal">
            {t('Suggest ideas')}
          </Label>
          <Switch
            id="ideas-enabled"
            checked={state.enabled}
            disabled={disabled}
            onCheckedChange={enabled => onChange({ enabled })}
          />
        </div>
        <div className="flex min-h-11 items-center gap-3">
          <Label htmlFor="ideas-daily" className="flex-1 font-normal">
            {t('A new batch every night')}
          </Label>
          <Switch
            id="ideas-daily"
            checked={state.auto === 'daily'}
            disabled={disabled || !state.enabled}
            onCheckedChange={daily => onChange({ auto: daily ? 'daily' : 'off' })}
          />
        </div>
        <div className="flex min-h-11 items-center gap-3">
          <span className="flex-1">{t('Ideas per batch')}</span>
          <ToggleGroup
            aria-label={t('Ideas per batch')}
            value={[String(state.count)]}
            disabled={disabled || !state.enabled}
            onValueChange={next => {
              if (next[0]) onChange({ count: Number(next[0]) });
            }}
            className="gap-0 rounded-full bg-foreground/8 p-0.5"
          >
            {COUNTS.map(count => (
              <ToggleGroupItem
                key={count}
                value={String(count)}
                className="h-7 min-w-8 rounded-full px-2 text-caption-1 text-muted-foreground aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-sm"
              >
                {count}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </div>
        <p className="pb-2 text-caption-1 text-muted-foreground leading-relaxed">
          {t('Each batch is one call to the background model. Refresh is limited to a few a day.')}
        </p>
      </div>
    </section>
  );
}
