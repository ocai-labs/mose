// Activity's slice of the page's domains: one entry's detail, asked when its dialog opens. The rows themselves come
// pushed in `activity` (app-state.ts), without their detail, so the list stays small however busy the feed is.
import type { ActivityDetail, ServerMessage } from '@mose/protocol';
import type { DomainLink } from './domain.ts';

/** Nothing kept: the dialog holds the detail it asked for. */
export type FeedSlice = Readonly<Record<string, never>>;

export const INITIAL_FEED: FeedSlice = {};

/** What the host pushes for the detail (nothing: it only answers). */
export function feedReducer(slice: FeedSlice, _message: ServerMessage): FeedSlice {
  return slice;
}

export class FeedActions {
  readonly #link: DomainLink<FeedSlice>;

  constructor(link: DomainLink<FeedSlice>) {
    this.#link = link;
  }

  /** One entry's detail; rejects for an entry the host no longer keeps. */
  async detail(id: string): Promise<ActivityDetail> {
    return (await this.#link.request({ t: 'activity.get', id }, 'activity.detail')).detail;
  }
}
