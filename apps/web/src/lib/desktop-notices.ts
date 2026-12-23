// Desktop notifications: only once the user asked for them with the button in Upcoming. The browser's
// permission alone is not enough (it may have been granted to this origin long ago, or for another page): the click
// is remembered in localStorage, and only both together turn them on.

/** The part of the browser's Notification the opt-in uses (tests pass their own). */
export interface NotificationApi {
  readonly permission: NotificationPermission;
  /** Older browsers take a callback and return undefined; newer ones return a promise. */
  requestPermission(
    callback?: (permission: NotificationPermission) => void,
  ): Promise<NotificationPermission> | undefined;
}

/** Where the click is remembered (localStorage by default; it can be missing or blocked). */
export interface OptInStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const OPT_IN_KEY = 'desktop-notices';
/** The click, when storage could not keep it: it lasts as long as the page. */
let clickedHere = false;

const browserApi = (): NotificationApi | undefined => (typeof Notification === 'undefined' ? undefined : Notification);

function browserStore(): OptInStore | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

/**
 * Where the user stands: the browser has none (unsupported), they have not asked yet (ask), they asked and the
 * browser blocks them (blocked), or they are on.
 */
export type DesktopState = 'unsupported' | 'ask' | 'blocked' | 'on';

function optedIn(store: OptInStore | undefined): boolean {
  if (clickedHere) return true;
  try {
    return store?.getItem(OPT_IN_KEY) === 'on';
  } catch {
    return false;
  }
}

export function desktopState(
  api: NotificationApi | undefined = browserApi(),
  store: OptInStore | undefined = browserStore(),
): DesktopState {
  if (!api) return 'unsupported';
  if (!optedIn(store)) return 'ask';
  if (api.permission === 'granted') return 'on';
  return api.permission === 'denied' ? 'blocked' : 'ask';
}

/** The browser's permission, asked for in either style (a callback, or the promise newer browsers return). */
export function requestPermission(api: NotificationApi): Promise<NotificationPermission> {
  return new Promise(resolve => {
    let answered = false;
    const answer = (permission: NotificationPermission) => {
      if (answered) return;
      answered = true;
      resolve(permission);
    };
    try {
      const pending = api.requestPermission(answer);
      if (pending && typeof pending.then === 'function') pending.then(answer, () => answer(api.permission));
    } catch {
      answer(api.permission);
    }
  });
}

/** The button's click: remembered, then the browser asked if it has not been yet. Its answer is the new state. */
export async function enableDesktop(
  api: NotificationApi | undefined = browserApi(),
  store: OptInStore | undefined = browserStore(),
): Promise<DesktopState> {
  if (!api) return 'unsupported';
  try {
    if (store) store.setItem(OPT_IN_KEY, 'on');
    else clickedHere = true;
  } catch {
    clickedHere = true;
  }
  if (api.permission === 'default') await requestPermission(api);
  return desktopState(api, store);
}
