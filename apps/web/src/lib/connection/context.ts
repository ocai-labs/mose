import { createContext, useContext, useMemo, useSyncExternalStore } from 'react';
import { type Situation, situation } from '@/lib/chat/situation.ts';
import type { ChatState } from './chat-slice.ts';
import { chatOf } from './conversations.ts';
import type { Domain } from './domain.ts';
import type { AppState, Session } from './session.ts';
import type { BrowserScreen } from './vnc.ts';

export interface AppServices {
  session: Session;
  /** The noVNC view of the box's browser; absent where nothing shows it (render tests). */
  screen?: BrowserScreen;
}
export const AppContext = createContext<AppServices | null>(null);

export const useServices = () => useContext(AppContext)!;

/**
 * The part of the session's state `select` picks, re-rendering only when that part changes (a text delta in one
 * conversation leaves the others' readers alone). select must return a part of the state, not build a new object.
 * The same snapshot serves server rendering, which the render tests use.
 */
export function useAppState<T>(select: (state: AppState) => T): T {
  const { store } = useServices().session;
  const read = () => select(store.get());
  return useSyncExternalStore(store.subscribe, read, read);
}

/** The conversation the main area shows: MAIN, a topic's id, or NEW_TOPIC. */
export const useCurrent = (): string => useAppState(state => state.current);

/** Every scheduled reminder and task (schedules), soonest first; the same array until the host sends a new list. */
export const useSchedules = () => useAppState(state => state.schedules);

/** The host has not built this domain yet: its pages show the empty state (NotConnected) instead of their content. */
export const useUnavailable = (domain: Domain): boolean => useAppState(state => state.unavailable[domain] === true);

/** A conversation's state, the open one's by default (the empty topic's has an idle turn and nothing in it). */
export function useConversation(id?: string): ChatState {
  const current = useCurrent();
  const target = id ?? current;
  return useAppState(state => chatOf(state.conversations, target));
}

/** The open conversation's situation, recomputed when the link, its turn or the browser's holder changes. */
export function useSituation(): Situation {
  const link = useAppState(state => state.link);
  const holder = useAppState(state => state.holder);
  const { turn } = useConversation();
  return useMemo(() => situation({ link, turn, holder }), [link, turn, holder]);
}
