import { PROTOCOL_VERSION } from '@mose/protocol';
import { useAppState } from '@/lib/connection/context.ts';
import { t } from '@/lib/i18n.ts';
import { Row, SettingsCard } from './shared.tsx';

/** The agent's model and the page's link to the host, with the protocol this page speaks. */
export function Developer() {
  const agentName = useAppState(state => state.agentName);
  const model = useAppState(state => state.model?.model);
  const link = useAppState(state => state.link);
  const linkText = {
    open: t('Connected'),
    connecting: t('Connecting to your computer'),
    unreachable: t("Can't reach your computer"),
  }[link];
  return (
    <SettingsCard className="py-1.5">
      <Row label={agentName} note={model ?? t('Not set up')}>
        <span className="text-muted-foreground text-subheadline">{linkText}</span>
      </Row>
      <Row label={t('Protocol')}>
        <span className="font-mono text-muted-foreground text-subheadline">{PROTOCOL_VERSION}</span>
      </Row>
    </SettingsCard>
  );
}
