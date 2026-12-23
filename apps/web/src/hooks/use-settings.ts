import type { SettingsState } from '@mose/protocol';
import { useCallback } from 'react';
import { useAppState, useServices } from '@/lib/connection/context.ts';
import { isUnavailable } from '@/lib/connection/domain.ts';
import type { Session } from '@/lib/connection/session.ts';
import { useRequest } from './use-request.ts';

export interface SettingsView {
  /** The host's settings: pushed, and asked for once each time the link opens; undefined while loading or not there. */
  state?: SettingsState | undefined;
  /** The host has not built settings yet: show NotConnected. */
  unavailable: boolean;
  /** Why they could not be read (with Retry), when there are none to show. */
  error?: string | undefined;
  retry(): void;
}

/**
 * The host's settings for a settings page: asked for once each time the link opens (and when the page mounts on an
 * open link), whether or not some were pushed before, since what is kept may be stale after a reconnect (e.g.
 * remoteAccess.busy). The answer lands in the store; until it does, what was kept stays on screen.
 */
export function useSettings(): SettingsView {
  const { session } = useServices();
  const state = useAppState(app => app.settings.state);
  const open = useAppState(app => app.link === 'open');
  const missing = state === undefined;
  const [answer, , retry] = useRequest(open ? () => session.domains.settings.get() : undefined, [session, open]);
  return {
    state,
    unavailable: missing && answer.unavailable === true,
    error: missing ? answer.error : undefined,
    retry,
  };
}

/**
 * A settings action from a page's control (a switch, a picker, a confirm): its refusal is the failure toast. One the
 * host has not built marks the domain instead (the page then shows NotConnected), so it is no failure.
 */
export function settingsAction(session: Pick<Session, 'fail'>, action: Promise<unknown>): Promise<void> {
  return action.then(
    () => {},
    (failure: unknown) => {
      if (!isUnavailable(failure)) session.fail(failure instanceof Error ? failure.message : String(failure));
    },
  );
}

/** settingsAction for a page's controls. */
export function useSettingsAction() {
  const { session } = useServices();
  return useCallback((action: Promise<unknown>) => void settingsAction(session, action), [session]);
}
