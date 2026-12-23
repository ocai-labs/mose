// Light, dark or follow the system. shadcn's dark theme keys off .dark on <html>.
import { useSyncExternalStore } from 'react';

export type ThemeMode = 'light' | 'dark' | 'system';
const KEY = 'theme-mode';
const system = matchMedia('(prefers-color-scheme: dark)');
const listeners = new Set<() => void>();

function read(): ThemeMode {
  // Storage can be missing or blocked; the page then simply follows the system.
  try {
    const value = localStorage.getItem(KEY);
    return value === 'light' || value === 'dark' ? value : 'system';
  } catch {
    return 'system';
  }
}

let mode = read();

function apply() {
  document.documentElement.classList.toggle('dark', mode === 'dark' || (mode === 'system' && system.matches));
}

export function setThemeMode(next: ThemeMode) {
  mode = next;
  try {
    if (next === 'system') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, next);
  } catch {
    /* per-tab only */
  }
  apply();
  for (const listener of listeners) listener();
}

export function startTheme() {
  apply();
  system.addEventListener('change', apply);
}

export const useThemeMode = () =>
  useSyncExternalStore(
    listener => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    () => mode,
  );
