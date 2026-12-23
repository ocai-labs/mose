// Settings → Connectors wording: the user's own MCP servers. Pure; the page is components/settings/connectors.tsx.
import { type Connector, type ConnectorsState, MAX_CONNECTORS } from '@mose/protocol';
import { t } from './i18n.ts';

/** The muted line under a server's name: its address's host while it works, else what is wrong. */
export function connectorNote(connector: Connector): string | undefined {
  if (connector.state === 'off') return t('Turned off');
  if (connector.state === 'starting') return t('Connecting…');
  if (connector.state !== 'working') return t('Not working');
  return connector.detail;
}

/** Whether the row's state is a problem the user may want to look at; a state from a newer host is one. */
export const connectorTrouble = (connector: Connector) =>
  connector.state !== 'working' && connector.state !== 'off' && connector.state !== 'starting';

/** One sentence for the detail page: whether the agent can use it now. */
export function connectorStatus(connector: Connector): string {
  if (connector.state === 'off') return t('Turned off. The agent does not use it.');
  if (connector.state === 'starting') return t('Connecting…');
  if (connector.state !== 'working')
    return connector.detail ? t('Not working: {reason}', { reason: connector.detail }) : t('Not working.');
  return t('Connected to {host}. The agent can use it.', { host: connector.detail ?? '' });
}

/** A server still connecting: the page asks again until it settles. */
export const connectorsPending = (state: ConnectorsState | undefined) =>
  !!state?.servers.some(server => server.state === 'starting');

/** Whether another server fits (at most MAX_CONNECTORS). */
export const canAddConnector = (state: ConnectorsState) => state.servers.length < MAX_CONNECTORS;

/** Why this is not a server address the host takes (https only), or undefined; the host checks it again. */
export function serverAddressProblem(text: string): string | undefined {
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    return t('That is not a web address. It starts with https://.');
  }
  if (url.protocol !== 'https:') return t('The server address must start with https://.');
  return undefined;
}
