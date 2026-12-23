import { useAppState } from '@/lib/connection/context.ts';

/** The time zone the user picked in Settings; undefined means the browser's own. */
export function useTimeZone() {
  return useAppState(state => state.settings.state?.timeZone);
}
