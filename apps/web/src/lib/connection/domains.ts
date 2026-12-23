// The page's domains beyond the chat, together: their slices in the page's state, one reducer that passes each host
// message to every domain's, and their actions (session.domains.library and so on). Each domain lives in its own file;
// this one only joins them, so adding to a domain never touches another's lines.
import type { ServerMessage } from '@mose/protocol';
import { ChatGptActions, type ChatGptSlice, chatgptReducer, INITIAL_CHATGPT } from './chatgpt.ts';
import { type DomainHost, domainLink, type Unavailable } from './domain.ts';
import { FeedActions, type FeedSlice, feedReducer, INITIAL_FEED } from './feed.ts';
import { GoalsActions, type GoalsSlice, goalsReducer, INITIAL_GOALS } from './goals.ts';
import { IdeasActions, type IdeasSlice, INITIAL_IDEAS, ideasReducer } from './ideas.ts';
import { INITIAL_LIBRARY, LibraryActions, type LibrarySlice, libraryReducer } from './library.ts';
import { INITIAL_PREVIEW, PreviewActions, type PreviewSlice, previewReducer } from './preview.ts';
import { INITIAL_REQUESTS, RequestsActions, type RequestsSlice, requestsReducer } from './requests.ts';
import { INITIAL_SEARCH, SearchActions, type SearchSlice, searchReducer } from './search.ts';
import { INITIAL_SERVICES, ServicesActions, type ServicesSlice, servicesReducer } from './services.ts';
import { INITIAL_SETTINGS, SettingsActions, type SettingsSlice, settingsReducer } from './settings.ts';
import { INITIAL_SYSTEM_FILES, SystemFilesActions, type SystemFilesSlice, systemFilesReducer } from './system-files.ts';

export interface DomainStates {
  library: LibrarySlice;
  preview: PreviewSlice;
  systemFiles: SystemFilesSlice;
  search: SearchSlice;
  settings: SettingsSlice;
  requests: RequestsSlice;
  feed: FeedSlice;
  services: ServicesSlice;
  chatgpt: ChatGptSlice;
  goals: GoalsSlice;
  ideas: IdeasSlice;
  /** The domains the host has not built yet (it answered `unavailable`): their pages show an empty state. */
  unavailable: Unavailable;
}

export const INITIAL_DOMAINS: DomainStates = {
  library: INITIAL_LIBRARY,
  preview: INITIAL_PREVIEW,
  systemFiles: INITIAL_SYSTEM_FILES,
  search: INITIAL_SEARCH,
  settings: INITIAL_SETTINGS,
  requests: INITIAL_REQUESTS,
  feed: INITIAL_FEED,
  services: INITIAL_SERVICES,
  chatgpt: INITIAL_CHATGPT,
  goals: INITIAL_GOALS,
  ideas: INITIAL_IDEAS,
  unavailable: {},
};

/** A host message through every domain's reducer; the same state when none changed. */
export function domainsReducer<S extends DomainStates>(state: S, message: ServerMessage): S {
  const next: Omit<DomainStates, 'unavailable'> = {
    library: libraryReducer(state.library, message),
    preview: previewReducer(state.preview, message),
    systemFiles: systemFilesReducer(state.systemFiles, message),
    search: searchReducer(state.search, message),
    settings: settingsReducer(state.settings, message),
    requests: requestsReducer(state.requests, message),
    feed: feedReducer(state.feed, message),
    services: servicesReducer(state.services, message),
    chatgpt: chatgptReducer(state.chatgpt, message),
    goals: goalsReducer(state.goals, message),
    ideas: ideasReducer(state.ideas, message),
  };
  const changed = (Object.keys(next) as (keyof typeof next)[]).some(domain => next[domain] !== state[domain]);
  return changed ? { ...state, ...next } : state;
}

/** The link opened or closed: a host that has since built a domain gets asked again. */
export const domainsRelinked = <S extends DomainStates>(state: S): S =>
  Object.keys(state.unavailable).length ? { ...state, unavailable: {} } : state;

/** Every domain's actions. */
export interface Domains {
  readonly library: LibraryActions;
  readonly preview: PreviewActions;
  readonly systemFiles: SystemFilesActions;
  readonly search: SearchActions;
  readonly settings: SettingsActions;
  readonly requests: RequestsActions;
  readonly feed: FeedActions;
  readonly services: ServicesActions;
  readonly chatgpt: ChatGptActions;
  readonly goals: GoalsActions;
  readonly ideas: IdeasActions;
}

/** The domains' actions on the page's state, which holds DomainStates. */
export function createDomains<S extends DomainStates>(host: DomainHost<S>): Domains {
  return {
    library: new LibraryActions(domainLink(host, 'library')),
    preview: new PreviewActions(domainLink(host, 'preview')),
    systemFiles: new SystemFilesActions(domainLink(host, 'systemFiles')),
    search: new SearchActions(domainLink(host, 'search')),
    settings: new SettingsActions(domainLink(host, 'settings')),
    requests: new RequestsActions(domainLink(host, 'requests')),
    feed: new FeedActions(domainLink(host, 'feed')),
    services: new ServicesActions(domainLink(host, 'services')),
    chatgpt: new ChatGptActions(domainLink(host, 'chatgpt')),
    goals: new GoalsActions(domainLink(host, 'goals')),
    ideas: new IdeasActions(domainLink(host, 'ideas')),
  };
}
